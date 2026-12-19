// @LeewayProBot public commands (community/probot/README.md). Each returns { text, buttons } (HTML text, inline keyboard
// rows or null). Read-only: no user data is stored or needed. Used by probot/bot.mjs (the bot-only service) and by the
// Crew Pass service (crew/bot.mjs), so /start looks the same before and after the Crew Pass launch.
// Rules the texts keep (and the tests check): no prices, no "buy", no promise of returns; the bot never asks for a seed
// phrase, a key or a payment; reports are never shown, only the round's public status from its owner-signed program.
import { TOKEN, burnSummary } from '../burns/snapshot.mjs';
import {
  CALLBACKS, EXPLORER, INSTALL, LANG_CALLBACK, commas, LINKS, SECURITY_EMAIL, cb, esc, fmtClock, fmtDate, fmtDateTime, fmtLeft, isTxHash, shortHash,
  startKeyboard, url, versionCmp, wholeTokens,
} from './lib.mjs';
import { LANGS, LANG_NAMES, menuFor, siteLink, tr } from './i18n.mjs';

/** The public commands, in menu order, with the BotFather menu descriptions (setMyCommands; English). */
export const PUBLIC_MENU_COMMANDS = Object.freeze(['start', 'burns', 'bounty', 'release', 'guard', 'faq', 'ca', 'help']);
export const PUBLIC_MENU = Object.freeze(menuFor('en', PUBLIC_MENU_COMMANDS));
/** The same menu per language: setMyCommands with language_code zh and ko (Telegram shows it to users of that language). */
export const PUBLIC_MENUS = Object.freeze(Object.fromEntries(LANGS.map((l) => [l, Object.freeze(menuFor(l, PUBLIC_MENU_COMMANDS))])));
export const PUBLIC_COMMANDS = Object.freeze(PUBLIC_MENU.map(([c]) => `/${c}`));
/** Crew Pass commands of the full service (crew/bot.mjs): the bot-only service answers them with "coming soon". */
export const CREW_ONLY = Object.freeze(['/crew', '/status', '/watch', '/watches', '/unwatch', '/threshold', '/alerts', '/profile', '/wallets', '/unlink', '/keep', '/privacy', '/delete', '/myid']);

const MEDALS = ['🥇', '🥈', '🥉'];

/** A group message that is exactly "ca" (any case, nothing else around it) asks for the contract address, like /ca. */
export const isCaTrigger = (text) => /^\s*ca\s*$/i.test(String(text ?? ''));
/** /contract is an alias of /ca; both share one per-group repeat limit. */
export const CA_ALIASES = Object.freeze(['/ca', '/contract']);

/**
 * @param {object} o
 * @param {object} o.sources     createSources()
 * @param {Function} [o.now]
 * @param {object}   [o.buys]      the buy feed (probot/buys.mjs createBuyFeed) or null (off). Carried on the returned object
 *                                (front.buys) so every runner that shares this front door also serves /buys in the feed's chats
 * @param {object}   [o.chatGuard] the chat guard (probot/chatguard.mjs createChatGuard) or null (off). Carried the same way
 *                                (front.chatGuard; front.guard is the /guard command): every runner whose groups go through this front door runs the same guard
 */
export function createPublicCommands({ sources, now = Date.now, buys = null, chatGuard = null }) {
  const crewLine = (lang = 'en') => (sources.crewLaunched()
    ? tr(lang)('pb.crewLine.live', { url: siteLink(LINKS.crew, lang) })
    : tr(lang)('pb.crewLine.soon'));

  function start(lang = 'en') {
    const t = tr(lang);
    return { text: t('pb.start', { safety: t('pb.safety') }), buttons: startKeyboard(lang) };
  }

  function help(lang = 'en') {
    return { text: tr(lang)('pb.help', { crewLine: crewLine(lang), website: siteLink(LINKS.website, lang), docs: LINKS.docs }), buttons: null };
  }

  async function burns(lang = 'en') {
    const t = tr(lang);
    const ledger = siteLink(LINKS.burns, lang);
    const r = await sources.burns();
    if (!r) {
      return {
        text: `${t('pb.burns.title')}\n\n${t('pb.burns.fail', { url: ledger })}`,
        buttons: [[url(t('pb.burns.btnLedger'), ledger)]],
      };
    }
    const d = r.data;
    const s = burnSummary(d);
    const last = Array.isArray(d.burns) && d.burns.length ? d.burns[d.burns.length - 1] : null;
    const lastOk = last && /^\d{1,78}$/.test(String(last.amount || '')) && typeof last.time === 'string';
    const proof = lastOk && isTxHash(last.tx) ? `${EXPLORER}/tx/${last.tx}` : null;
    const when = esc(r.at ? fmtDateTime(r.at, lang) : t('pb.burns.unknownTime'));
    const src = r.source === 'live'
      ? t('pb.burns.srcLive', { block: Number.isInteger(d.headBlock) ? t('pb.burns.atBlock', { block: esc(commas(d.headBlock)) }) : '', when })
      : t(r.source === 'stale' ? 'pb.burns.srcStale' : 'pb.burns.srcSnapshot', { when });
    const lines = [
      t('pb.burns.title'),
      '',
      t('pb.burns.burned', { tokens: esc(s.tokens) }),
      t('pb.burns.share', { pct: esc(s.pct) }),
      t('pb.burns.count', { count: esc(s.count) }),
    ];
    if (lastOk) {
      lines.push(t('pb.burns.latest', {
        tokens: esc(wholeTokens(last.amount)), date: esc(fmtDate(last.time, lang) || last.time.slice(0, 10)),
        proof: proof ? t('pb.burns.proof', { link: `<a href="${esc(proof)}">${esc(shortHash(last.tx))}</a>` }) : '',
      }));
    }
    lines.push('', src, '', t('pb.burns.every', { url: ledger }));
    const buttons = [[url(t('pb.burns.btnLedger'), ledger), ...(proof ? [url(t('pb.burns.btnProof'), proof)] : [])]];
    return { text: lines.join('\n'), buttons };
  }

  function bounty(lang = 'en') {
    const t = tr(lang);
    const r = sources.round();
    const howTo = [
      t('pb.bounty.howTitle'),
      t('pb.bounty.howGithub', { url: LINKS.report }),
      t('pb.bounty.howEmail', { email: SECURITY_EMAIL }),
      t('pb.bounty.howNever'),
    ];
    const buttons = [[url(t('pb.bounty.btnRules'), LINKS.bounty)], [url(t('pb.bounty.btnReport'), LINKS.report)]];
    if (!r || r.none || r.error) {
      const why = r?.error === 'unverified' ? t('pb.bounty.unverified') : t('pb.bounty.datesAtLaunch');
      return { text: [t('pb.bounty.intro'), '', why, '', ...howTo, '', t('pb.bounty.rulesStatus', { url: LINKS.bounty })].join('\n'), buttons };
    }
    const p = r.program;
    const st = sources.roundStatusAt(r);
    const tNow = now();
    const n = r.id.replace(/^round-/, '');
    const dt = (x) => esc(fmtDateTime(x, lang));
    const statusLine = {
      open: () => t('pb.bounty.st.open', { end: dt(p.end), left: esc(fmtLeft(Date.parse(p.end) - tNow, lang)) }),
      upcoming: () => t('pb.bounty.st.upcoming', { start: dt(p.start), in: esc(fmtLeft(Date.parse(p.start) - tNow, lang)), end: dt(p.end) }),
      closed: () => t('pb.bounty.st.closed', { end: dt(p.end) }),
      none: () => t('pb.bounty.st.none'),
      winners: () => t('pb.bounty.st.winners'),
      soon: () => t('pb.bounty.st.soon'),
    }[st.key]?.() || esc(st.label);
    const prizes = ['first', 'second', 'third'].map((k, i) => `${MEDALS[i]} ${esc(commas(p.prizes[k]))}`).join(' · ');
    const pts = p.points;
    const lines = [
      t('pb.bounty.title', { n: esc(n) }),
      '',
      statusLine,
      '',
      t('pb.bounty.prizes'),
      prizes,
      t('pb.bounty.points', {
        critical: esc(pts.critical), high: esc(pts.high), medium: esc(pts.medium), low: esc(pts.low),
        bonus: p.qualityBonusPct ? t('pb.bounty.bonus', { pct: esc(p.qualityBonusPct) }) : '',
      }),
      ...(Array.isArray(p.scope) && p.scope.length ? [t('pb.bounty.scope', { scope: esc(p.scope.join(', ')) })] : []),
      t('pb.bounty.testOnly'),
      '',
      ...howTo,
      '',
      t('pb.bounty.rulesBoard', { url: LINKS.bounty }),
      t('pb.bounty.signed'),
    ];
    return { text: lines.join('\n'), buttons };
  }

  async function release(lang = 'en') {
    const t = tr(lang);
    const r = await sources.release();
    if (!r) {
      return {
        text: ['📦 <b>leeway-mcp</b>', '', t('pb.release.fail'), '', t('pb.release.install'), `<code>${esc(INSTALL)}</code>`, '', t('pb.release.releases', { url: LINKS.releases })].join('\n'),
        buttons: [[url('📦 npm', LINKS.npm), url(t('pb.release.btnReleases'), LINKS.releases)]],
      };
    }
    const v = r.value;
    const lines = [
      `📦 <b>leeway-mcp ${esc(v.version)}</b>${v.date ? t('pb.release.released', { date: esc(fmtDate(`${v.date}T00:00:00Z`, lang) || v.date) }) : ''}`,
      ...(v.title ? [`<b>${esc(v.title)}</b>`] : []),
    ];
    // the release title and the "what's new" lines are quoted from the English release notes, as published
    if (v.bullets.length) lines.push('', t('pb.release.whatsNew'), ...v.bullets.map((b) => `• ${esc(b)}`));
    lines.push('', t('pb.release.install'), `<code>${esc(INSTALL)}</code>`, '', t('pb.release.notes', { url: esc(v.notesUrl) }));
    if (r.stale) lines.push('', t('pb.release.stale', { time: esc(fmtClock(r.at)) }));
    return { text: lines.join('\n'), buttons: [[url(t('pb.release.btnNotes'), v.notesUrl), url('📦 npm', LINKS.npm)], [url(t('pb.release.btnSetup'), LINKS.docs)]] };
  }

  function guard(lang = 'en') {
    const t = tr(lang);
    const g = sources.guard();
    const store = (name, v) => t('pb.guard.store', { name, version: v ? t('pb.guard.storeVersion', { version: esc(v) }) : '' });
    const storeMax = [g.chrome, g.firefox].filter(Boolean).sort(versionCmp).at(-1) || null;
    const lines = [
      t('pb.guard.title'),
      '',
      t('pb.guard.what'),
      t('pb.guard.local'),
      '',
      t('pb.guard.status'),
      store('Chrome', g.chrome),
      store('Firefox', g.firefox),
    ];
    if (g.repo && storeMax && versionCmp(g.repo, storeMax) > 0) lines.push(t('pb.guard.lag', { repo: esc(g.repo) }));
    lines.push(t('pb.guard.limits'), '', t('pb.guard.how', { url: siteLink(LINKS.guard, lang) }));
    return { text: lines.join('\n'), buttons: [[url(t('pb.guard.btnChrome'), LINKS.chrome), url(t('pb.guard.btnFirefox'), LINKS.firefox)]] };
  }

  function faq(lang = 'en') {
    const t = tr(lang);
    const q = (n) => `<b>${t(`pb.faq.q${n}`)}</b>\n`;
    const access = sources.crewLaunched() ? t('pb.faq.accessLive', { url: siteLink(LINKS.crew, lang) }) : t('pb.faq.accessSoon');
    const text = [
      t('pb.faq.title'),
      '',
      q(1) + t('pb.faq.a1'),
      '',
      q(2) + t('pb.faq.a2'),
      '',
      q(3) + t('pb.faq.a3'),
      '',
      q(4) + t('pb.faq.a4'),
      '',
      q(5) + t('pb.faq.a5', { url: LINKS.report, email: SECURITY_EMAIL }),
      '',
      q(6) + t('pb.faq.a6', { access }),
      '',
      q(7) + t('pb.faq.a7', { channel: LINKS.channel, x: LINKS.x, website: siteLink(LINKS.website, lang) }),
      '',
      t('pb.safety'),
    ].join('\n');
    return { text, buttons: [[url(t('kb.docs'), LINKS.docs), url(t('pb.faq.btnToken'), LINKS.token)]] };
  }

  /** /ca and /contract (and a bare "ca" in a group): the token contract, in a code block so it copies with one tap. */
  function contract(lang = 'en') {
    const t = tr(lang);
    const text = [
      t('pb.ca.title'),
      '',
      `<code>${TOKEN}</code>`,
      '',
      'Robinhood Chain · Uniswap v4 (ETH)',
      `<a href="${LINKS.tokenOnChain}">Blockscout</a> · <a href="${LINKS.chart}">${t('pb.ca.chart')}</a> · <a href="${LINKS.token}">leeway.icu/token.html</a>`,
      '',
      t('pb.ca.check'),
    ].join('\n');
    return { text, buttons: null };
  }

  /** The Crew Pass button and the Crew Pass commands of the full service, while this bot runs alone. */
  function crewSoon(lang = 'en') {
    const t = tr(lang);
    const crew = siteLink(LINKS.crew, lang);
    return sources.crewLaunched()
      ? { text: t('pb.crew.live', { url: crew, safety: t('pb.safety') }), buttons: [[url(t('kb.crew'), crew)]] }
      : { text: t('pb.crew.soon', { channel: LINKS.channel, safety: t('pb.safety') }), buttons: null };
  }

  /** /lang: how the language is chosen, and a button per language that shows /start in it (stateless: nothing is kept). */
  function lang(langNow = 'en') {
    return { text: tr(langNow)('pb.lang'), buttons: [LANGS.map((l) => cb(LANG_NAMES[l], `pb:lang:${l}`))] };
  }

  /**
   * An inline button press. -> { toast, alert, out } (out = a reply for the same chat, or null). The Crew Pass button
   * answers "coming soon" as a popup while the launch switch is off and sends nothing to the chat.
   */
  async function onCallback(data, langNow = 'en') {
    if (data === CALLBACKS.burns) return { out: await burns(langNow) };
    if (data === CALLBACKS.bounty) return { out: bounty(langNow) };
    if (data === CALLBACKS.faq) return { out: faq(langNow) };
    if (data === CALLBACKS.help) return { out: help(langNow) };
    if (data === CALLBACKS.crew) {
      if (!sources.crewLaunched()) return { toast: tr(langNow)('pb.crew.toast'), alert: true, out: null };
      return { out: crewSoon(langNow) };
    }
    const l = LANG_CALLBACK.exec(String(data));
    if (l) return { out: start(l[1]) };
    return null;
  }

  const commands = { '/start': start, '/help': help, '/burns': burns, '/bounty': bounty, '/release': release, '/guard': guard, '/faq': faq, '/ca': contract, '/contract': contract, '/lang': lang };
  /** "/start burns" (a deep link t.me/LeewayProBot?start=burns) opens that command. -> (lang) => reply, or null. */
  const startPayload = (arg) => (/^(burns|bounty|release|guard|faq|help|ca|lang)$/.test(String(arg || '').trim()) ? commands[`/${arg.trim()}`] : null);

  return { commands, start, help, burns, bounty, release, guard, faq, contract, crewSoon, lang, onCallback, startPayload, crewLine, crewLaunched: () => sources.crewLaunched(), buys, chatGuard };
}
