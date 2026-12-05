// Leeway Crew Pass bot: @LeewayProBot (docs/telegram/BOT.md). Private chats only; started by server.mjs when
// CREW_BOT_TOKEN is set (env only, never logged, never a token of another Leeway bot).
//
// Commands (the same list as the bot's menu):
//   /crew                what Crew Pass is, plus a one-time join link (10 minutes, single use, this account only)
//   /status              pass state, countdown to active, linked wallets (masked)
//   /watch 0x… [chain]   watch a wallet (store side; alert delivery ships with Wallet Watch, M2)
//   /watches             watched wallets, with ids; /unwatch <id> stops one
//   /wallets             linked wallets; /unlink 0x… removes one
//   /privacy             what is stored and for how long
//   /delete              delete the member, linked wallets and watches immediately (asks for confirmation)
//   /help                how Leeway Crew works (/start shows the same)
//   owner: /crewstats    counts only
import { escapeHtml as esc, makeTelegram } from '../contest/lib.mjs';
import { isMain } from '../rewards/lib.mjs';
import { CHAINS, CrewError, chainKeyOf, fmtTokens, isAddr, isOpen, lc, maskAddr } from './lib/config.mjs';
import { ANTI_PHISHING, LinkError } from './lib/link.mjs';
import { limiter } from './lib/net.mjs';
import { eventMessage, evaluateMember, fmtDuration, passView } from './lib/recheck.mjs';

export const BOT_LIMITS = Object.freeze({ commands: { max: 8, windowMs: 60_000 }, freshStatus: { max: 1, windowMs: 5 * 60_000 }, deleteConfirmMs: 5 * 60_000 });
export const COMMANDS = Object.freeze(['/crew', '/status', '/watch', '/watches', '/unwatch', '/wallets', '/unlink', '/privacy', '/delete', '/help']);
const utc = (t) => new Date(t).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
const STATE_LABEL = { none: 'No pass yet', pending: 'Pending', active: 'Active', grace: 'Grace period', paused: 'Paused' };

/**
 * @param {object} o
 * @param {string} o.token        Telegram bot token (only used to build API URLs; never logged)
 * @param {object} o.store, o.cfg, o.linker, o.holding
 * @param {Function} o.exclusions makeExclusions(cfg)
 * @param {Function} [o.fetchImpl] Telegram fetch (tests: fake)
 * @param {string} [o.ownerId]    Telegram id allowed to /crewstats
 */
export function createCrewBot(o) {
  const { store, cfg, linker, holding, exclusions } = o;
  const now = o.now || Date.now;
  const log = o.log || ((m) => console.log(`[crew-bot] ${m}`));
  const owner = o.ownerId ? String(o.ownerId) : '';
  const api = makeTelegram(o.token, o.fetchImpl || globalThis.fetch);
  const cmdLimit = limiter(BOT_LIMITS.commands.max, BOT_LIMITS.commands.windowMs, now);
  const freshLimit = limiter(BOT_LIMITS.freshStatus.max, BOT_LIMITS.freshStatus.windowMs, now);
  const confirmDelete = new Map(); // tg id -> deadline (ms)
  const warned = new Map(); // tg id -> when "too many messages" was last sent
  const T = () => `${fmtTokens(cfg.thresholdWei)} $LEEWAY`;
  const chainNames = (keys = cfg.launchChains) => keys.map((k) => CHAINS[k].name).join(' and ');
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const freeLine = () => `${plural(cfg.freeTier.wallets, 'wallet')} on ${plural(cfg.freeTier.chains, 'chain')}`;
  const crewLine = () => `up to ${plural(cfg.crewTier.wallets, 'wallet')} on ${chainNames()}`;
  const evaluate = (memberId, reason) => evaluateMember({ store, holding, cfg, exclusions, memberId, reason, now, log });
  const reply = (chatId, html) => api('sendMessage', { chat_id: chatId, text: html, parse_mode: 'HTML', disable_web_page_preview: true });
  /** Telegram notice (server.mjs and the re-check use it). Never throws. */
  const notify = (chatId, html) => reply(chatId, html).catch((e) => log(`notice failed: ${String(e.message).slice(0, 120)}`));

  const HELP_LIST = [
    '/crew  what Crew Pass is, and your one-time join link',
    '/status  your pass, the countdown, linked wallets',
    '/wallets  linked wallets · /unlink 0x… removes one',
    '/watch 0x… [chain]  watch a wallet',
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
      `Wallet Watch: free for everyone on ${esc(freeLine())}; crew members get ${esc(crewLine())}.`,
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
    try { link = linker.issueCode(msg.from.id, msg.chat.id); } catch (e) {
      if (e instanceof LinkError) return esc(e.message);
      throw e;
    }
    const m = store.getMemberByTg(msg.from.id);
    const has = m ? store.walletsOf(m.id).length : 0;
    return [
      ...intro,
      '• Link a wallet with one free sign-in message: no transaction, no gas.',
      `• While your linked wallets together hold at least <b>${esc(T())}</b>, measured as the lowest combined balance over the last ${esc(cfg.windowHours)} hours, you are crew. New holders see a countdown.`,
      `• Crew: Wallet Watch for ${esc(crewLine())}. Free for everyone: ${esc(freeLine())}.`,
      '• Nothing is locked, staked or sent anywhere: your tokens stay in your wallet. Perks may change during the beta.',
      '',
      `<b>${esc(ANTI_PHISHING)}</b>`,
      '',
      `Your one-time join link (works once, for ${esc(Math.round(cfg.codeTtlMs / 60_000))} minutes, only for this Telegram account${has ? '; linking another wallet adds its balance' : ''}):`,
      esc(link.url),
      'Check that the page is on leeway.icu before you connect a wallet. Do not forward this link.',
    ].join('\n');
  }

  async function cmdStatus(msg) {
    let m = store.getMemberByTg(msg.from.id);
    if (!m || (!store.walletsOf(m.id).length && m.state === 'none')) return isOpen(cfg) ? 'No Crew Pass yet. Send /crew to link a wallet.' : 'Crew Pass is not open yet. /crew explains it.';
    let extra = '';
    if (isOpen(cfg) && store.walletsOf(m.id).length && (!m.checkedAt || now() - m.checkedAt > 10 * 60_000) && !freshLimit.hit(String(msg.from.id))) {
      const r = await evaluate(m.id, 'recheck');
      if (r.ok) { m = r.member; if (r.event) extra = eventMessage(r.event, m, cfg) || ''; }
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
      if (v.state === 'grace') s += `: crew perks stay on until ${esc(utc(v.graceEnds))}, then the pass pauses unless the ${esc(cfg.windowHours)}-hour minimum is back at the threshold.`;
      if ((v.state === 'pending' || v.state === 'paused') && v.countdownMs !== null) s += `: active in about <b>${esc(fmtDuration(v.countdownMs))}</b> (${esc(utc(v.activeAt))}) if your linked wallets keep holding.`;
      else if (v.state === 'pending' || v.state === 'paused') s += `: your linked wallets hold less than ${esc(T())} together right now.`;
      L.push(s);
      L.push(`Needs: at least ${esc(T())} together, the lowest combined balance over ${esc(cfg.windowHours)} hours · grace ${esc(cfg.graceHours)} hours`);
      if (v.windowMin !== null) L.push(`Lowest over the window: ${esc(v.windowMin)} · now: ${esc(v.current)}${v.checkedAt ? ` (checked ${esc(utc(v.checkedAt))})` : ''}`);
    }
    L.push(wallets.length ? `Linked wallets: ${wallets.map((w) => `<code>${esc(maskAddr(w.address))}</code>`).join(', ')}` : 'Linked wallets: none (/crew)');
    L.push(`Wallet Watch: ${al.tier === 'crew' ? `crew tier, ${esc(crewLine())}` : `free tier, ${esc(freeLine())}`} · ${watched.length} watched${watched.some((w) => !w.active) ? `, ${watched.filter((w) => !w.active).length} paused` : ''} (/watches)`);
    return (extra ? `${extra}\n\n` : '') + L.join('\n');
  }

  function cmdWallets(msg) {
    const m = store.getMemberByTg(msg.from.id);
    const ws = m ? store.walletsOf(m.id) : [];
    if (!ws.length) return 'No linked wallets. Send /crew to link one with a sign-in message.';
    return [
      '<b>Linked wallets</b> (their balances add up toward the pass)',
      ...ws.map((w) => `• <code>${esc(maskAddr(w.address))}</code> ${w.kind === 'erc1271' ? '(contract wallet) ' : ''}since ${esc(utc(w.linkedAt).slice(0, 10))}`),
      '',
      'Link another with /crew. Remove one with /unlink followed by its full address: if the pass needs it, the pass pauses at once.',
    ].join('\n');
  }

  async function cmdUnlink(msg, arg) {
    const a = arg.split(/\s+/)[0] || '';
    if (!isAddr(a)) return 'Send /unlink followed by the full wallet address (0x + 40 hex characters). /wallets lists them.';
    const m = store.getMemberByTg(msg.from.id);
    if (!m || !store.unlinkWallet(m.id, a)) return 'That wallet is not linked to your account. /wallets lists your linked wallets.';
    const r = await evaluate(m.id, 'unlink');
    const L = [`Unlinked <code>${esc(maskAddr(a))}</code>.`];
    if (r.ok && r.event) L.push(eventMessage(r.event, r.member, cfg, { reason: 'unlink' }));
    else if (r.ok) L.push(`Pass: ${esc(STATE_LABEL[r.member.state] || r.member.state)}.`);
    else L.push('Your pass status will update within the hour.');
    return L.join('\n');
  }

  function cmdWatch(msg, arg) {
    const [a, chainArg, ...rest] = arg.split(/\s+/).filter(Boolean);
    if (!a || rest.length) return `Send /watch 0x… [chain]. Chains: ${esc(cfg.launchChains.join(', '))}.`;
    if (!isAddr(a)) return 'That is not a valid wallet address (0x followed by 40 hex characters).';
    const m = store.ensureMember(msg.from.id, msg.chat.id);
    const al = store.allowanceOf(m);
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
    for (const w of added) L.push(`Watching <code>${esc(maskAddr(w.address))}</code> on ${esc(CHAINS[w.chain].name)} (id <b>${w.watchId}</b>). Large outgoing transfers: above $${esc(w.rules.largeOutflowUsd.toLocaleString('en-US'))}.`);
    L.push(...notes);
    if (added.length) L.push('Alerts are not sent yet: delivery ships with Wallet Watch, the next milestone. Your list is saved and is watched as soon as it ships.');
    return L.join('\n');
  }

  function cmdWatches(msg) {
    const m = store.getMemberByTg(msg.from.id);
    const ws = m ? store.listWatches(m.id) : [];
    const al = store.allowanceOf(m);
    const tier = al.tier === 'crew' ? `Crew tier: ${crewLine()}.` : `Free tier: ${freeLine()}. Crew Pass: ${crewLine()} (/crew).`;
    if (!ws.length) return `No watched wallets. Send /watch 0x… [chain].\n${esc(tier)}`;
    return [
      '<b>Watched wallets</b>',
      ...ws.map((w) => `• id <b>${w.watchId}</b> · <code>${esc(maskAddr(w.address))}</code> on ${esc(CHAINS[w.chain]?.name || w.chain)} · above $${esc(w.rules.largeOutflowUsd.toLocaleString('en-US'))}${w.active ? '' : ' · <i>paused (beyond your current tier, kept)</i>'}`),
      '',
      esc(tier),
      'Stop one with /unwatch &lt;id&gt;. Alert delivery ships with Wallet Watch (next milestone).',
    ].join('\n');
  }

  function cmdUnwatch(msg, arg) {
    const id = Number(String(arg).trim().replace(/^#/, ''));
    if (!Number.isSafeInteger(id) || id < 1) return 'Send /unwatch followed by the id from /watches.';
    const m = store.getMemberByTg(msg.from.id);
    if (!m) return 'No watch with that id. See /watches.';
    try { store.removeWatch(m.id, id); } catch (e) { if (e instanceof CrewError) return esc(e.message); throw e; }
    return `Stopped watching id ${id}.`;
  }

  const cmdPrivacy = () => [
    '<b>Privacy</b>',
    'Stored: your Telegram user id, the wallets you link (and when), your pass status computed from public chain data, and the wallets you watch with their alert settings. Nothing else: no name, no username, no phone number, no IP address.',
    'Never published: the member list, who holds what, who watches which wallet.',
    'Join links expire after 10 minutes and are deleted within two hours. Alert texts are kept at most 7 days.',
    '/delete removes your member record, linked wallets and watches immediately.',
    'Full policy: https://leeway.icu/privacy.html#crew',
  ].join('\n');

  function cmdDelete(msg, arg) {
    const key = String(msg.from.id);
    if (arg.trim().toLowerCase() === 'confirm') {
      const deadline = confirmDelete.get(key);
      confirmDelete.delete(key);
      if (!deadline || now() > deadline) return 'Send /delete first, then /delete confirm within 5 minutes.';
      const gone = store.deleteMemberByTg(key);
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
      `Linked wallets: ${s.linkedWallets} · watched wallets: ${s.watchedWallets}`,
      isOpen(cfg) ? `Threshold ${esc(T())} · window ${cfg.windowHours} h · grace ${cfg.graceHours} h` : 'Not open (thresholdTokens is null)',
    ].join('\n');
  }

  const commands = { '/crew': cmdCrew, '/status': cmdStatus, '/watch': cmdWatch, '/watches': cmdWatches, '/unwatch': cmdUnwatch, '/wallets': cmdWallets, '/unlink': cmdUnlink, '/privacy': cmdPrivacy, '/delete': cmdDelete, '/help': cmdHelp, '/start': cmdHelp };
  const unknown = () => `I understand ${COMMANDS.join(' ')}.`;

  /** One Telegram update. Returns the reply HTML (null when ignored). Private chats only. */
  async function handleUpdate(update) {
    const msg = update?.message;
    if (!msg || msg.chat?.type !== 'private' || !msg.from || msg.from.is_bot || typeof msg.text !== 'string') return null;
    const uid = String(msg.from.id);
    if (cmdLimit.hit(uid)) {
      if (now() - (warned.get(uid) ?? -Infinity) >= BOT_LIMITS.commands.windowMs) { warned.set(uid, now()); await reply(msg.chat.id, 'Too many messages. Please wait a minute.').catch(() => {}); }
      return null;
    }
    const m = msg.text.trim().match(/^(\/[a-z_]+)(?:@\w+)?(?:\s+([\s\S]*))?$/i);
    const cmd = m ? m[1].toLowerCase() : null; const arg = (m?.[2] || '').trim().slice(0, 300);
    let out;
    try {
      if (cmd === '/crewstats') out = owner && String(msg.from.id) === owner ? cmdStats() : unknown();
      else if (cmd && commands[cmd]) out = await commands[cmd](msg, arg);
      else out = unknown();
    } catch (e) {
      log(`command ${cmd} failed: ${String(e.message).slice(0, 160)}`);
      out = 'Something went wrong. Please try again in a minute.';
    }
    await reply(msg.chat.id, out).catch((e) => log(`reply failed: ${String(e.message).slice(0, 120)}`));
    return out;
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

  return { handleUpdate, pollOnce, run, notify };
}

if (isMain(import.meta.url)) {
  console.error('Run the Crew service with: node crew/server.mjs (it starts the bot when CREW_BOT_TOKEN is set).');
  process.exit(2);
}
