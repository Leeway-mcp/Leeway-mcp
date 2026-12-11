// @LeewayProBot public commands (community/probot/README.md). Each returns { text, buttons } (HTML text, inline keyboard
// rows or null). Read-only: no user data is stored or needed. Used by probot/bot.mjs (the bot-only service) and by the
// Crew Pass service (crew/bot.mjs), so /start looks the same before and after the Crew Pass launch.
// Rules the texts keep (and the tests check): no prices, no "buy", no promise of returns; the bot never asks for a seed
// phrase, a key or a payment; reports are never shown, only the round's public status from its owner-signed program.
import { TOKEN, burnSummary } from '../burns/snapshot.mjs';
import {
  CALLBACKS, EXPLORER, INSTALL, commas, LINKS, SAFETY, SECURITY_EMAIL, esc, fmtClock, fmtDate, fmtDateTime, fmtLeft, isTxHash, shortHash,
  startKeyboard, url, versionCmp, wholeTokens,
} from './lib.mjs';

/** The public commands, in menu order, with the BotFather menu descriptions (setMyCommands). */
export const PUBLIC_MENU = Object.freeze([
  ['start', 'welcome and quick links'],
  ['burns', 'live $LEEWAY burns on Robinhood Chain'],
  ['bounty', 'Break Leeway: status, prizes, how to report'],
  ['release', 'latest leeway-mcp version and what is new'],
  ['guard', 'Leeway Guard browser extension'],
  ['faq', 'short answers to common questions'],
  ['ca', '$LEEWAY contract address'],
  ['help', 'all commands'],
]);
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
  const crewLine = () => (sources.crewLaunched()
    ? `⛵ Crew Pass is live: ${LINKS.crew}`
    : '⛵ Crew Pass: coming soon.');

  function start() {
    const text = [
      '👋 <b>Welcome to Leeway</b>',
      '',
      'Leeway keeps AI agents\' money safe: spending limits in code, not in the prompt. It is an open-source MCP server that '
        + 'checks, simulates and limits every payment your agent makes, plus <b>Leeway Guard</b>, a free browser extension that '
        + 'shows what a transaction will really do before you sign.',
      '',
      '$LEEWAY is the community token, on Robinhood Chain.',
      '',
      'Tap a button, or try /burns · /bounty · /release · /guard · /faq · /help',
      '',
      SAFETY,
    ].join('\n');
    return { text, buttons: startKeyboard() };
  }

  function help() {
    const text = [
      '<b>Leeway bot</b> · commands',
      '',
      '/start · welcome and quick links',
      '/burns · live $LEEWAY burns, with on-chain proof',
      '/bounty · Break Leeway: status, prizes, how to report privately',
      '/release · the latest leeway-mcp version and what is new',
      '/guard · Leeway Guard, the browser extension',
      '/faq · short answers to common questions',
      '/ca · the $LEEWAY contract address (also /contract)',
      '/help · this list',
      '',
      crewLine(),
      'In groups I answer commands only, and say hi when mentioned.',
      '',
      `Website: ${LINKS.website} · Docs: ${LINKS.docs}`,
    ].join('\n');
    return { text, buttons: null };
  }

  async function burns() {
    const r = await sources.burns();
    if (!r) {
      return {
        text: `🔥 <b>$LEEWAY burns</b>\n\nI couldn't read the burns from Robinhood Chain right now. Please try again in a few minutes.\n\nLive ledger: ${LINKS.burns}`,
        buttons: [[url('🔥 Burn ledger', LINKS.burns)]],
      };
    }
    const d = r.data;
    const s = burnSummary(d);
    const last = Array.isArray(d.burns) && d.burns.length ? d.burns[d.burns.length - 1] : null;
    const lastOk = last && /^\d{1,78}$/.test(String(last.amount || '')) && typeof last.time === 'string';
    const proof = lastOk && isTxHash(last.tx) ? `${EXPLORER}/tx/${last.tx}` : null;
    const when = r.at ? `${fmtDate(r.at)}, ${fmtClock(r.at)}` : 'an unknown time';
    const src = r.source === 'live'
      ? `<i>Read live from Robinhood Chain${Number.isInteger(d.headBlock) ? ` at block ${esc(commas(d.headBlock))}` : ''}, ${esc(when)}.</i>`
      : r.source === 'stale'
        ? `<i>I couldn't reach the chain just now, so this is the last read (${esc(when)}).</i>`
        : `<i>I couldn't reach the chain just now, so this is the last published snapshot (${esc(when)}).</i>`;
    const lines = [
      '🔥 <b>$LEEWAY burns</b>',
      '',
      `Burned: <b>${esc(s.tokens)} $LEEWAY</b>`,
      `Share of total supply: <b>${esc(s.pct)}</b>`,
      `Burns: <b>${esc(s.count)}</b> transfers to <code>0x…dEaD</code>, an address nobody has the key to`,
    ];
    if (lastOk) {
      lines.push(`Latest: <b>${esc(wholeTokens(last.amount))} $LEEWAY</b> on ${esc(fmtDate(last.time) || last.time.slice(0, 10))}`
        + (proof ? ` · proof: <a href="${esc(proof)}">${esc(shortHash(last.tx))}</a>` : ''));
    }
    lines.push('', src, '', `Every burn, with its transaction: ${LINKS.burns}`);
    const buttons = [[url('🔥 Burn ledger', LINKS.burns), ...(proof ? [url('🔎 Latest proof', proof)] : [])]];
    return { text: lines.join('\n'), buttons };
  }

  function bounty() {
    const r = sources.round();
    const howTo = [
      '<b>How to report (privately)</b>',
      `GitHub private vulnerability reporting: ${LINKS.report}`,
      `No GitHub? Email ${SECURITY_EMAIL} with SECURITY in the subject.`,
      'Never post a bug in a chat or any public place, and never send it to anyone by DM.',
    ];
    const buttons = [[url('🐛 Rules & leaderboard', LINKS.bounty)], [url('🔒 Report privately', LINKS.report)]];
    if (!r || r.none || r.error) {
      const why = r?.error === 'unverified' ? 'I couldn\'t verify the owner-signed round program right now, so I won\'t quote it.' : 'The next round\'s dates are announced at launch.';
      return { text: ['🐛 <b>Break Leeway</b> · the Leeway bug bounty', '', why, '', ...howTo, '', `Rules and status: ${LINKS.bounty}`].join('\n'), buttons };
    }
    const p = r.program;
    const st = sources.roundStatusAt(r);
    const t = now();
    const n = r.id.replace(/^round-/, '');
    const statusLine = {
      open: `Status: <b>🟢 Open</b> · closes ${esc(fmtDateTime(p.end))} (<b>${esc(fmtLeft(Date.parse(p.end) - t))} left</b>)`,
      upcoming: `Status: <b>🕓 Upcoming</b> · opens ${esc(fmtDateTime(p.start))} (in ${esc(fmtLeft(Date.parse(p.start) - t))}), closes ${esc(fmtDateTime(p.end))}`,
      closed: `Status: <b>🔒 Closed</b> since ${esc(fmtDateTime(p.end))} · triage, then the owner signs and publishes the final standings`,
      none: '<b>Closed</b> · no valid findings',
      winners: '<b>Closed</b> · the winners are signed and published',
      soon: 'Dates are announced at launch.',
    }[st.key] || esc(st.label);
    const prizes = ['first', 'second', 'third'].map((k, i) => `${MEDALS[i]} ${esc(commas(p.prizes[k]))}`).join(' · ');
    const pts = p.points;
    const lines = [
      `🐛 <b>Break Leeway · Round ${esc(n)}</b>`,
      '',
      statusLine,
      '',
      '<b>Prizes</b> (top 3 by points, in $LEEWAY):',
      prizes,
      `Points: critical ${esc(pts.critical)} · high ${esc(pts.high)} · medium ${esc(pts.medium)} · low ${esc(pts.low)}`
        + (p.qualityBonusPct ? ` (+${esc(p.qualityBonusPct)}% with a working proof of concept and a suggested fix)` : ''),
      ...(Array.isArray(p.scope) && p.scope.length ? [`Scope: ${esc(p.scope.join(', '))}`] : []),
      'Test only on testnets and your own wallets.',
      '',
      ...howTo,
      '',
      `Rules and leaderboard: ${LINKS.bounty}`,
      '<i>Read from the owner-signed round program (signature verified). Reports stay private: I never show them.</i>',
    ];
    return { text: lines.join('\n'), buttons };
  }

  async function release() {
    const r = await sources.release();
    if (!r) {
      return {
        text: ['📦 <b>leeway-mcp</b>', '', 'I couldn\'t read the latest version from npm right now. Please try again in a few minutes.', '', 'Install or update:', `<code>${esc(INSTALL)}</code>`, '', `Releases: ${LINKS.releases}`].join('\n'),
        buttons: [[url('📦 npm', LINKS.npm), url('📝 Releases', LINKS.releases)]],
      };
    }
    const v = r.value;
    const lines = [
      `📦 <b>leeway-mcp ${esc(v.version)}</b>${v.date ? ` · released ${esc(fmtDate(`${v.date}T00:00:00Z`) || v.date)}` : ''}`,
      ...(v.title ? [`<b>${esc(v.title)}</b>`] : []),
    ];
    if (v.bullets.length) lines.push('', '<b>What\'s new</b>', ...v.bullets.map((b) => `• ${esc(b)}`));
    lines.push('', 'Install or update:', `<code>${esc(INSTALL)}</code>`, '', `Release notes: ${esc(v.notesUrl)}`);
    if (r.stale) lines.push('', `<i>npm didn't answer just now; this is what it said at ${esc(fmtClock(r.at))}.</i>`);
    return { text: lines.join('\n'), buttons: [[url('📝 Release notes', v.notesUrl), url('📦 npm', LINKS.npm)], [url('📚 Setup guide', LINKS.docs)]] };
  }

  function guard() {
    const g = sources.guard();
    const store = (name, v) => `${name}: live${v ? ` · store version ${esc(v)}` : ''}`;
    const storeMax = [g.chrome, g.firefox].filter(Boolean).sort(versionCmp).at(-1) || null;
    const lines = [
      '🛡 <b>Leeway Guard</b> · free browser extension',
      '',
      'Guard reads every transaction and signature request on any dApp, simulates it on live chain state and tells you what will '
        + 'actually happen (tokens out and in, approvals, permits, look-alike addresses, sanctioned addresses) <b>before your wallet opens</b>. '
        + 'You always make the final call.',
      'Local, open source (MIT), no account, no telemetry. Works with MetaMask, Rabby, Coinbase Wallet and other browser wallets.',
      '',
      '<b>Status</b>',
      store('Chrome', g.chrome),
      store('Firefox', g.firefox),
    ];
    if (g.repo && storeMax && versionCmp(g.repo, storeMax) > 0) {
      lines.push(`The open-source repo is at ${esc(g.repo)}; the stores get each new build after their review, so the store version can lag behind.`);
    }
    lines.push('Guard warns and explains; it is not a guarantee, and it does not check every chain.', '', `How it works: ${LINKS.guard}`);
    return { text: lines.join('\n'), buttons: [[url('🧩 Add to Chrome', LINKS.chrome), url('🦊 Add to Firefox', LINKS.firefox)]] };
  }

  function faq() {
    const q = (n, a) => `<b>${n}</b>\n${a}`;
    const text = [
      '❓ <b>Leeway FAQ</b>',
      '',
      q('What is Leeway?', 'An open-source (MIT) MCP server that gives AI agents a guarded wallet: daily and per-payment limits, risk scans, a simulation before anything is signed, and human approval above your thresholds, all enforced in code. Leeway Guard brings the same checks to your browser. Both are free.'),
      '',
      q('Is it audited?', 'Not by an outside audit firm yet. Every release goes through internal red-team reviews, and the public bug bounty, Break Leeway, is open to everyone: /bounty'),
      '',
      q('Does Leeway hold my keys?', 'No. Leeway runs on your own machine, and Guard runs in your own browser. Your keys stay with you; the team never sees, stores or asks for them.'),
      '',
      q('Hardware wallets?', 'Yes, through a browser wallet extension: connect your Ledger or Trezor to MetaMask, Rabby or a similar wallet, and Guard checks each request before your wallet asks the device to sign.'),
      '',
      q('Found a bug?', `Report it privately: ${LINKS.report} (or ${SECURITY_EMAIL}). Please don't post it in a chat. Valid security reports can win in Break Leeway.`),
      '',
      q('What is $LEEWAY for?', `Access: ${sources.crewLaunched() ? `Crew Pass, holder access to hosted Leeway features (${LINKS.crew})` : 'Crew Pass, holder access to hosted Leeway features, coming soon'}. Burns: hosted services will be paid by burning, and every burn is public (/burns). Bounty: Break Leeway prizes are paid in $LEEWAY. There are no holder rewards, no staking and no payouts. Leeway and Guard never need the token.`),
      '',
      q('Where do I follow Leeway?', `Channel: ${LINKS.channel} · X: ${LINKS.x} · Website: ${LINKS.website}`),
      '',
      SAFETY,
    ].join('\n');
    return { text, buttons: [[url('📚 Docs', LINKS.docs), url('🪙 Token page', LINKS.token)]] };
  }

  /** /ca and /contract (and a bare "ca" in a group): the token contract, in a code block so it copies with one tap. */
  function contract() {
    const text = [
      '📜 <b>$LEEWAY contract</b>',
      '',
      `<code>${TOKEN}</code>`,
      '',
      'Robinhood Chain · Uniswap v4 (ETH)',
      `<a href="${LINKS.tokenOnChain}">Blockscout</a> · <a href="${LINKS.chart}">Chart</a> · <a href="${LINKS.token}">leeway.icu/token.html</a>`,
      '',
      '🛡 Always check the address here or on leeway.icu. Admins never DM first.',
    ].join('\n');
    return { text, buttons: null };
  }

  /** The Crew Pass button and the Crew Pass commands of the full service, while this bot runs alone. */
  function crewSoon() {
    return sources.crewLaunched()
      ? { text: `⛵ <b>Crew Pass</b>\n\nCrew Pass is live. The rules and the join page: ${LINKS.crew}\n\n${SAFETY}`, buttons: [[url('⛵ Crew Pass', LINKS.crew)]] }
      : { text: `⛵ <b>Crew Pass</b> is coming soon.\n\nFollow ${LINKS.channel} for the launch. Until then: /help\n\n${SAFETY}`, buttons: null };
  }

  /**
   * An inline button press. -> { toast, alert, out } (out = a reply for the same chat, or null). The Crew Pass button
   * answers "coming soon" as a popup while the launch switch is off and sends nothing to the chat.
   */
  async function onCallback(data) {
    if (data === CALLBACKS.burns) return { out: await burns() };
    if (data === CALLBACKS.bounty) return { out: bounty() };
    if (data === CALLBACKS.faq) return { out: faq() };
    if (data === CALLBACKS.help) return { out: help() };
    if (data === CALLBACKS.crew) {
      if (!sources.crewLaunched()) return { toast: '⛵ Crew Pass is coming soon. Follow t.me/leewaymcp for the launch.', alert: true, out: null };
      return { out: crewSoon() };
    }
    return null;
  }

  const commands = { '/start': start, '/help': help, '/burns': burns, '/bounty': bounty, '/release': release, '/guard': guard, '/faq': faq, '/ca': contract, '/contract': contract };
  /** "/start burns" (a deep link t.me/LeewayProBot?start=burns) opens that command. */
  const startPayload = (arg) => (/^(burns|bounty|release|guard|faq|help|ca)$/.test(String(arg || '').trim()) ? commands[`/${arg.trim()}`] : null);

  return { commands, start, help, burns, bounty, release, guard, faq, contract, crewSoon, onCallback, startPayload, crewLine, crewLaunched: () => sources.crewLaunched(), buys, chatGuard };
}
