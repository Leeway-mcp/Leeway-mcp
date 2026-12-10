// Quests module for the community bot (contest/bot.mjs loads it). Commands:
//   /link 0xWallet [signature]   link one wallet (one wallet per Telegram user, one user per wallet)
//   /github <username> [public]  link a GitHub account proven with a one-time code in its bio or a public gist
//   /github public | /github hide   show or hide the linked GitHub name on the public leaderboard (hidden by default)
//   /survey                      answer the season survey (inline buttons, once per survey id)
//   /points                      your points breakdown and rank (from the latest published standings)
//   /quests                      the rules
//   /stop, /resume               opt out of / back into announcements (the bot never DMs anyone else)
//   owner: /season (stats), /announce_survey (one DM per user per survey, only to users who started the bot)
// Private data (Telegram ids, survey answers) lives in quests/data/ (gitignored) and is never published.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { verifyMessage } from 'viem';
import { checkWallet, escapeHtml as esc, isChannelMember, readJson, shortAddr } from '../contest/lib.mjs';
import {
  DEFAULT_DATA, DEFAULT_QCONFIG, DEFAULT_SITE, DEFAULT_SURVEY, GITHUB_LOGIN, activeSeason, checkGithubProof, cleanText,
  currentSeason, fmtUtc, isBlockedError, loadQuestsConfig, loadSurvey, makeGithub, openStore, questsExcluded, retryAfterSec,
} from './lib.mjs';

const lc = (s) => String(s).toLowerCase();
const isoAt = (ms) => new Date(ms).toISOString();
const sentAt = (msg, now) => (Number.isFinite(msg?.date) ? msg.date * 1000 : now());
const newCode = () => `leeway-${randomBytes(5).toString('hex')}`;
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I/L
/** Short one-time code for the wallet message, e.g. 7F3K2Q. */
export const walletCode = () => [...randomBytes(6)].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
export const GITHUB_ATTEMPTS = { max: 5, windowMs: 3_600_000 };
/**
 * The exact plain-text message the user signs (EIP-191 personal_sign). It binds the season, the wallet, a one-time code
 * and the Telegram user id, so a signature cannot be replayed for another code, another account or another season.
 */
export const linkMessage = (seasonId, wallet, code, telegramId) => `Leeway Season ${seasonId}: I own ${wallet} · code ${code} · telegram ${telegramId}`;
/** Safety wording shown with every signature request (also published in quests/README.md). */
export const SIGNATURE_NOTICE = 'This is a message signature, not a transaction: it is free and it cannot move funds. We never ask for a seed phrase or private key.';

/** Options for createBot({ quests }) from the environment (CLI). */
export function questsOptionsFromEnv(env = process.env) {
  const surveyFile = env.QUESTS_SURVEY || DEFAULT_SURVEY;
  return {
    qcfg: loadQuestsConfig(env.QUESTS_CONFIG || DEFAULT_QCONFIG),
    survey: fs.existsSync(surveyFile) ? loadSurvey(surveyFile) : null,
    dataDir: env.QUESTS_DATA_DIR || DEFAULT_DATA,
    siteDir: env.QUESTS_SITE_DIR === 'none' ? null : env.QUESTS_SITE_DIR || DEFAULT_SITE,
  };
}

/**
 * @param {object} ctx from bot.mjs ({ api, reply, now, log, isOwner }) plus
 *   { qcfg, survey, dataDir, siteDir, githubFetch?, githubToken?, sleep? }
 */
export function createQuestsModule(ctx) {
  const { api, reply, now, log, isOwner, qcfg, survey = null, dataDir = DEFAULT_DATA, siteDir = DEFAULT_SITE } = ctx;
  const sleep = ctx.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const store = openStore(dataDir);
  const excluded = questsExcluded(qcfg);
  const gh = makeGithub({ fetchImpl: ctx.githubFetch || globalThis.fetch, token: ctx.githubToken !== undefined ? ctx.githubToken : (process.env.GITHUB_TOKEN || null), now });
  const ghHits = new Map();
  const mod = { name: 'quests', lastAnnounce: null };
  let announcing = false;

  const userOf = (p, id) => (p.users[String(id)] ||= { userId: id, startedAt: isoAt(now()), optOut: false });
  /** Season open for linking: the active one or the next upcoming one. */
  const linkSeason = (t) => qcfg.seasons.find((s) => t < Date.parse(s.end)) || null;
  const surveyOpen = (t) => { const s = activeSeason(qcfg, t); return s && survey && survey.id === s.surveyId ? s : null; };

  /* ---------- users who started the bot (for announcements) ---------- */
  function observe(msg) {
    const p = store.participants(); const key = String(msg.from.id);
    const u = p.users[key];
    if (!u) { userOf(p, msg.from.id); store.saveParticipants(p); return; }
    if (u.blocked) { u.blocked = false; store.saveParticipants(p); } // they wrote to us, so they unblocked the bot
  }

  /* ---------- /link ---------- */
  async function cmdLink(msg, arg) {
    const t = sentAt(msg, now);
    const s = linkSeason(t);
    if (!s) return 'No season is open for linking right now.';
    const p = store.participants(); const key = String(msg.from.id); const u = userOf(p, msg.from.id);
    if (!arg) {
      return u.wallet
        ? `Your linked wallet: <code>${esc(shortAddr(u.wallet.address))}</code>. To change it send <code>/link 0xNewWallet</code>.`
        : 'Link the wallet that should receive a prize if you place: <code>/link 0xYourWalletAddress</code>';
    }
    const [rawWallet, sig] = arg.split(/\s+/);
    const chk = checkWallet(rawWallet, { token: qcfg.token }, excluded);
    if (chk.error === 'invalid') return 'That is not a valid EVM address. Send <code>/link 0x…</code> with your 42-character wallet address.';
    if (chk.error === 'zero') return 'The zero address cannot be linked. Send your own wallet.';
    if (chk.error === 'token') return 'That is the $LEEWAY token contract, not a wallet. Send your own wallet.';
    if (chk.error === 'excluded') return 'That address cannot take part (burn, pool, treasury or team address). Send your own wallet.';
    const { wallet } = chk;
    const other = Object.values(p.users).find((x) => x.wallet && lc(x.wallet.address) === lc(wallet) && String(x.userId) !== key);
    if (other) return 'That wallet is already linked by another participant. One wallet per person.';
    if (u.wallet && lc(u.wallet.address) === lc(wallet)) return `That wallet is already linked: <code>${esc(shortAddr(wallet))}</code>.`;

    if (qcfg.wallet.proof === 'signature') {
      const pend = u.walletPending;
      const fresh = pend && lc(pend.address) === lc(wallet) && pend.season === s.id && t - Date.parse(pend.issuedAt) < 86_400_000;
      if (!sig) {
        if (!fresh) { u.walletPending = { address: wallet, code: walletCode(), season: s.id, issuedAt: isoAt(t) }; store.saveParticipants(p); }
        return [
          '<b>Prove you own this wallet</b>',
          '1. Sign this exact message with that wallet (personal_sign / "Sign message" in MetaMask, Rabby, Rainbow, or etherscan.io/verifiedSignatures):',
          `<code>${esc(linkMessage(s.id, wallet, u.walletPending.code, msg.from.id))}</code>`,
          `2. Send <code>/link ${esc(wallet)} 0xYourSignature</code>`,
          '',
          esc(SIGNATURE_NOTICE),
          'Regular wallets only for now (smart-contract wallets such as Safe cannot be linked yet). The code expires in 24 hours and works once.',
        ].join('\n');
      }
      if (!/^0x[0-9a-fA-F]{130}$/.test(sig)) return 'That signature does not look right (expected 0x followed by 130 hex characters).';
      if (!fresh) return `Send <code>/link ${esc(wallet)}</code> first to get the message to sign (codes expire after 24 hours).`;
      let ok = false;
      try { ok = await verifyMessage({ address: wallet, message: linkMessage(pend.season, wallet, pend.code, msg.from.id), signature: sig }); } catch { ok = false; }
      if (!ok) return 'The signature does not match this wallet and message. Sign the exact message I sent you (with your code and Telegram id) using the same wallet.';
    }
    const at = isoAt(t);
    const prev = u.wallet;
    u.wallet = { address: wallet, linkedAt: at, firstLinkedAt: prev?.firstLinkedAt ?? at, proof: qcfg.wallet.proof };
    delete u.walletPending;
    store.saveParticipants(p);
    store.event({ at, type: prev ? 'wallet-change' : 'wallet-link', userId: msg.from.id, wallet, ...(prev && { from: prev.address }), proof: qcfg.wallet.proof });
    return `${prev ? 'Wallet changed' : 'Wallet linked'}: <code>${esc(shortAddr(wallet))}</code>. Prizes for season ${esc(s.id)} go to this wallet. Its balance does not count for points. See /points.`;
  }

  /* ---------- /github ---------- */
  const ghLimited = (userId, t) => {
    const xs = (ghHits.get(userId) || []).filter((x) => t - x < GITHUB_ATTEMPTS.windowMs);
    if (xs.length >= GITHUB_ATTEMPTS.max) { ghHits.set(userId, xs); return true; }
    xs.push(t); ghHits.set(userId, xs); return false;
  };
  async function cmdGithub(msg, arg) {
    const t = sentAt(msg, now);
    if (!linkSeason(t)) return 'No season is open right now.';
    const p = store.participants(); const key = String(msg.from.id); const u = userOf(p, msg.from.id);
    const parts = arg.split(/\s+/).filter(Boolean);
    const first = lc(parts[0] || '');
    if ((first === 'public' || first === 'hide') && parts.length === 1) {
      if (!u.github) return 'Link a GitHub account first: <code>/github yourname</code>';
      u.github.public = first === 'public'; store.saveParticipants(p);
      return u.github.public ? 'Your GitHub name will be shown on the public leaderboard.' : 'Your GitHub name is hidden on the public leaderboard (only your points are shown).';
    }
    const issue = () => {
      u.githubPending = { code: newCode(), issuedAt: isoAt(t) }; store.saveParticipants(p);
      return [
        `Your one-time code: <code>${esc(u.githubPending.code)}</code>`,
        '1. Put it in your GitHub profile bio, or in a public gist (description, file name or content).',
        '2. Send <code>/github yourname</code> here. Add <code>public</code> at the end to show your GitHub name on the leaderboard (hidden by default).',
        '3. After the link is confirmed you can remove the code.',
        `The code expires in ${esc(qcfg.github.codeTtlHours)} hours.`,
      ].join('\n');
    };
    if (!parts.length) {
      if (u.github) return `Linked GitHub account: <code>${esc(u.github.login)}</code> (${u.github.public ? 'shown' : 'hidden'} on the leaderboard). Send <code>/github public</code> or <code>/github hide</code> to change.`;
      return issue();
    }
    const login = parts[0]; const wantPublic = lc(parts[1] || '') === 'public';
    if (!GITHUB_LOGIN.test(login)) return 'That is not a valid GitHub username.';
    if (u.github && lc(u.github.login) === lc(login)) {
      if (wantPublic && !u.github.public) { u.github.public = true; store.saveParticipants(p); }
      return `GitHub account <code>${esc(u.github.login)}</code> is already linked.`;
    }
    if (Object.values(p.users).some((x) => x.github && lc(x.github.login) === lc(login) && String(x.userId) !== key)) return 'That GitHub account is already linked by another participant.';
    const pend = u.githubPending;
    if (!pend || t - Date.parse(pend.issuedAt) >= qcfg.github.codeTtlHours * 3_600_000) return issue();
    if (ghLimited(msg.from.id, now())) return 'Too many GitHub checks. Please wait an hour and try again.';
    let res;
    try { res = await checkGithubProof(gh, login, pend.code, { minAccountAgeDays: qcfg.github.minAccountAgeDays, nowMs: now() }); } catch (e) {
      log(`github check failed: ${e.message}`);
      return 'I could not reach GitHub right now. Please try again later.';
    }
    if (!res.ok) {
      if (res.reason === 'no-user') return 'I could not find that GitHub account.';
      if (res.reason === 'not-user') return 'That is an organization, not a personal GitHub account.';
      if (res.reason === 'too-new') return `GitHub accounts must be at least ${esc(qcfg.github.minAccountAgeDays)} days old to take part.`;
      return `I could not find your code <code>${esc(pend.code)}</code> in the public bio or public gists of that account. Add it there (it must be your own account), then send the command again.`;
    }
    if (Object.values(p.users).some((x) => x.github && x.github.id === res.id && String(x.userId) !== key)) return 'That GitHub account is already linked by another participant.';
    const at = isoAt(t);
    u.github = { login: res.login, id: res.id, verifiedAt: at, public: wantPublic, where: res.where };
    delete u.githubPending;
    store.saveParticipants(p);
    store.event({ at, type: 'github-link', userId: msg.from.id, githubId: res.id, where: res.where });
    return `GitHub account <code>${esc(res.login)}</code> linked (${wantPublic ? 'shown' : 'hidden'} on the leaderboard). You can remove the code now. Stars, confirmed issues and merged PRs are counted at season end.`;
  }

  /* ---------- /survey ---------- */
  const total = () => survey.questions.length;
  function renderQuestion(i) {
    const q = survey.questions[i];
    const head = `<b>Question ${i + 1}/${total()}</b>\n${esc(q.text)}`;
    const skip = q.optional ? [[{ text: 'Skip', callback_data: `sv:${survey.id}:${i}:s` }]] : [];
    if (q.type === 'text') {
      return { html: `${head}\nReply with one message, up to ${q.maxLength} characters.${q.optional ? ' Or tap Skip.' : ''}`, ...(skip.length && { markup: { inline_keyboard: skip } }) };
    }
    const btn = (o, j) => ({ text: String(o).slice(0, 60), callback_data: `sv:${survey.id}:${i}:${j}` });
    const rows = q.scale
      ? [q.options.slice(0, 6).map((o, j) => btn(o, j)), q.options.slice(6).map((o, j) => btn(o, j + 6))].filter((r) => r.length)
      : q.options.map((o, j) => [btn(o, j)]);
    return { html: head, markup: { inline_keyboard: [...rows, ...skip] } };
  }
  function advance(a, rec, userId, t) {
    rec.step += 1;
    if (rec.step >= total()) {
      rec.completedAt = isoAt(t);
      store.saveAnswers(a);
      store.event({ at: rec.completedAt, type: 'survey-complete', userId, survey: survey.id });
      const s = activeSeason(qcfg, t);
      return `Thank you! Survey complete${s ? ` (+${s.points.survey} points for season ${esc(s.id)})` : ''}. Your answers stay private.`;
    }
    store.saveAnswers(a);
    return renderQuestion(rec.step);
  }
  function cmdSurvey(msg) {
    const t = sentAt(msg, now);
    if (!surveyOpen(t)) return 'There is no survey open right now.';
    const a = store.answers(); const key = String(msg.from.id);
    const bySurvey = (a.surveys[survey.id] ||= {});
    let rec = bySurvey[key];
    if (rec?.completedAt) return 'You already completed this survey. Thank you!';
    const isNew = !rec;
    if (!rec) { rec = bySurvey[key] = { startedAt: isoAt(t), step: 0, answers: {} }; store.saveAnswers(a); }
    const q = renderQuestion(rec.step);
    return isNew ? { ...q, html: `<b>${esc(survey.title || 'Survey')}</b>\n${esc(survey.intro || '')}\n\n${q.html}` } : q;
  }
  async function onCallback(cq) {
    const m = /^sv:([A-Za-z0-9._-]+):(\d+):(\d+|s)$/.exec(cq.data);
    if (!m) return null;
    const t = now();
    if (!surveyOpen(t) || m[1] !== survey.id) return { toast: 'This survey is closed.' };
    const a = store.answers(); const rec = a.surveys[survey.id]?.[String(cq.from.id)];
    if (!rec) return { toast: 'Send /survey to start.' };
    if (rec.completedAt) return { toast: 'You already completed this survey.' };
    if (Number(m[2]) !== rec.step) return { toast: 'That question was already answered.' };
    const q = survey.questions[rec.step];
    if (m[3] === 's') {
      if (!q.optional) return { toast: 'This question is required.' };
      rec.answers[q.id] = null;
    } else {
      const j = Number(m[3]);
      if (q.type !== 'choice' || !(j < q.options.length)) return { toast: 'Invalid answer.' };
      rec.answers[q.id] = q.options[j];
    }
    return { toast: 'Saved', out: advance(a, rec, cq.from.id, t) };
  }
  function onText(msg) {
    const t = sentAt(msg, now);
    if (!surveyOpen(t)) return null;
    const a = store.answers(); const rec = a.surveys[survey.id]?.[String(msg.from.id)];
    if (!rec || rec.completedAt) return null;
    const q = survey.questions[rec.step];
    if (q.type !== 'text') return 'Please tap one of the buttons above (or send /survey to see the question again).';
    const c = cleanText(msg.text, q.maxLength);
    if (c.error === 'too-long') return `Too long: please keep it under ${q.maxLength} characters. Nothing was saved.`;
    if (c.error) return `Please send some text${q.optional ? ', or tap Skip' : ''}.`;
    rec.answers[q.id] = c.value;
    return advance(a, rec, msg.from.id, t);
  }

  /* ---------- /points, /quests ---------- */
  function cmdPoints(msg) {
    const t = now();
    const s = currentSeason(qcfg, t);
    const p = store.participants(); const u = p.users[String(msg.from.id)] || {};
    const done = survey && survey.id === s.surveyId && store.answers().surveys[survey.id]?.[String(msg.from.id)]?.completedAt;
    const lines = [`<b>Season ${esc(s.id)}</b>: ${esc(fmtUtc(s.start))} → ${esc(fmtUtc(s.end))}`];
    lines.push(u.wallet ? `Wallet: <code>${esc(shortAddr(u.wallet.address))}</code>` : 'Wallet: not linked. Send <code>/link 0xYourWallet</code> (required to rank).');
    lines.push(done ? `Survey: done (+${s.points.survey})` : 'Survey: not done yet. Send /survey');
    lines.push(u.github ? `GitHub: <code>${esc(u.github.login)}</code> linked (${u.github.public ? 'shown' : 'hidden'})` : 'GitHub: not linked. Send /github');
    lines.push(`Telegram: +${s.points.telegram} if you are still in ${esc(qcfg.channel)} when the season ends`);
    const snap = siteDir ? readJson(path.join(siteDir, `season-${s.id}.json`), null) : null;
    const e = snap && u.wallet ? snap.leaderboard.find((x) => lc(x.wallet) === lc(u.wallet.address)) : null;
    if (e) {
      lines.push('', `<b>Rank #${e.rank}</b> of ${snap.participants}, <b>${e.points}</b> points (${snap.status === 'closed' ? 'final' : `provisional, ${esc(fmtUtc(snap.generatedAt))}`})`,
        `telegram ${e.breakdown.telegram} + survey ${e.breakdown.survey} + github ${e.breakdown.github}`);
    } else if (snap) {
      lines.push('', `Not on the published standings (${esc(fmtUtc(snap.generatedAt))}). Ranking needs a linked wallet${s.minGithubPoints ? ` and at least ${s.minGithubPoints} GitHub points (send /github)` : ''}.`);
    } else lines.push('', 'Standings are published on leeway.icu during the season; GitHub points are computed from public data then.');
    return lines.join('\n');
  }
  function cmdQuests() {
    const s = currentSeason(qcfg, now()); const g = s.points.github;
    return [
      `<b>Leeway activity season ${esc(s.id)}</b>`,
      `${esc(fmtUtc(s.start))} → ${esc(fmtUtc(s.end))}`,
      `Prizes: ${s.prizes.map((x) => `#${x.rank} ${esc(x.tokens)} $LEEWAY`).join(', ')}`,
      '',
      '<b>Points (only verifiable actions count)</b>',
      `• Telegram: ${s.points.telegram} for being in ${esc(qcfg.channel)} at season end`,
      `• Survey: ${s.points.survey} for completing the season survey once (/survey)`,
      `• GitHub (${esc(qcfg.github.repo)}): star ${g.star}, issue confirmed by maintainers ${g.confirmedIssue} (max ${g.maxConfirmedIssues}), merged PR ${g.mergedPr} (max ${g.maxMergedPrs})`,
      '',
      `Start with <code>/link 0xYourWallet</code>, then /github and /survey. Check /points.${s.minGithubPoints ? ` To rank you need at least ${s.minGithubPoints} GitHub points.` : ''} Token balances do not count.`,
      'One wallet, one Telegram account and one GitHub account per person. Team, pool and treasury wallets never rank.',
      'Ties go to the earliest qualifying action. The full rules and the method to re-check every result are public.',
      '/stop turns off announcements. The team never DMs you first and never asks for a seed phrase or key.',
    ].join('\n');
  }
  function setOptOut(msg, optOut) {
    const p = store.participants(); const u = userOf(p, msg.from.id);
    u.optOut = optOut; store.saveParticipants(p);
    store.event({ at: isoAt(now()), type: optOut ? 'opt-out' : 'opt-in', userId: msg.from.id });
    return optOut
      ? 'Done: I will not send you announcements. Commands still work. Send /resume to turn announcements back on.'
      : 'Announcements are back on (at most one message per survey). Send /stop to turn them off.';
  }

  /* ---------- owner ---------- */
  function cmdSeason() {
    const t = now(); const s = currentSeason(qcfg, t);
    const users = Object.values(store.participants().users);
    const sv = survey ? Object.values(store.answers().surveys[survey.id] || {}) : [];
    const state = t < Date.parse(s.start) ? 'not started' : t < Date.parse(s.end) ? 'live' : 'ended';
    return [
      `<b>Season ${esc(s.id)}</b> (${state}): ${esc(fmtUtc(s.start))} → ${esc(fmtUtc(s.end))}`,
      `Users who started the bot: <b>${users.length}</b> (opted out ${users.filter((u) => u.optOut).length}, blocked ${users.filter((u) => u.blocked).length})`,
      `Wallets linked: <b>${users.filter((u) => u.wallet).length}</b>`,
      `GitHub linked: <b>${users.filter((u) => u.github).length}</b> (public ${users.filter((u) => u.github?.public).length})`,
      survey ? `Survey ${esc(survey.id)}: completed <b>${sv.filter((r) => r.completedAt).length}</b>, in progress ${sv.filter((r) => !r.completedAt).length}` : 'Survey: none loaded',
      `Next: <code>node quests/season.mjs live --season ${esc(s.id)}</code> for provisional standings, <code>close</code> after the end.`,
    ].join('\n');
  }

  function announceTargets() {
    const p = store.participants(); const done = survey ? store.answers().surveys[survey.id] || {} : {};
    const skip = { optedOut: 0, already: 0, completed: 0, blocked: 0 };
    const ids = [];
    for (const [key, u] of Object.entries(p.users).sort((x, y) => Number(x[0]) - Number(y[0]))) {
      if (isOwner(key)) continue;
      if (u.optOut) skip.optedOut++;
      else if (u.blocked) skip.blocked++;
      else if (u.announced?.[survey.id]) skip.already++;
      else if (done[key]?.completedAt) skip.completed++;
      else ids.push(key);
    }
    return { ids, skip };
  }
  async function runAnnounce(ids, ownerChat) {
    const s = activeSeason(qcfg, now());
    const text = [
      `<b>New Leeway survey: ${esc(survey.title || survey.id)}</b>`,
      `${survey.questions.length} short questions${s ? `, +${s.points.survey} points for season ${esc(s.id)}` : ''}. Send /survey to answer.`,
      '',
      'This is the only message about this survey. Send /stop to never get announcements.',
    ].join('\n');
    const gap = Math.ceil(1000 / qcfg.announce.messagesPerSecond);
    const res = { sent: 0, blocked: 0, failed: 0, skipped: 0 };
    for (const key of ids) {
      const p = store.participants(); const u = p.users[key];
      if (!u || u.optOut || u.blocked || u.announced?.[survey.id]) { res.skipped++; continue; }
      // Recorded BEFORE sending: a crash can at worst miss someone, never message them twice.
      (u.announced ||= {})[survey.id] = isoAt(now());
      store.saveParticipants(p);
      let done = false;
      for (let attempt = 0; attempt < 3 && !done; attempt++) {
        try {
          await api('sendMessage', { chat_id: u.userId, text, parse_mode: 'HTML', disable_web_page_preview: true });
          res.sent++; done = true;
        } catch (e) {
          const ra = retryAfterSec(e);
          if (ra !== null && attempt < 2) { await sleep((ra + 1) * 1000); continue; }
          if (isBlockedError(e)) { const p2 = store.participants(); p2.users[key].blocked = true; store.saveParticipants(p2); res.blocked++; } else { res.failed++; log(`announce failed: ${e.message}`); }
          done = true;
        }
      }
      await sleep(gap);
    }
    store.event({ at: isoAt(now()), type: 'announce-survey', survey: survey.id, ...res });
    if (ownerChat) await reply(ownerChat, `Survey notice done: sent <b>${res.sent}</b>, blocked ${res.blocked}, failed ${res.failed}, skipped ${res.skipped}.`);
    return res;
  }
  function cmdAnnounceSurvey(msg) {
    if (!surveyOpen(now())) return 'No survey is open right now (check the season dates and surveyId in quests/config.json).';
    if (announcing) return 'A survey notice is already being sent.';
    const { ids, skip } = announceTargets();
    if (!ids.length) return `Nobody to notify (opted out ${skip.optedOut}, already notified ${skip.already}, completed ${skip.completed}, blocked ${skip.blocked}).`;
    announcing = true;
    mod.lastAnnounce = runAnnounce(ids, msg.chat.id).finally(() => { announcing = false; });
    return `Sending the survey notice to <b>${ids.length}</b> users at most ${qcfg.announce.messagesPerSecond}/s (skipped: opted out ${skip.optedOut}, already notified ${skip.already}, completed ${skip.completed}, blocked ${skip.blocked}). I will report when done.`;
  }

  /** Last-known Telegram membership helper for season.mjs (re-checked at close there). */
  mod.isMember = (userId) => isChannelMember(api, qcfg.channel, userId);

  return Object.assign(mod, {
    help: ['/link', '/github', '/survey', '/points', '/quests', '/stop'],
    commands: {
      '/link': cmdLink, '/github': cmdGithub, '/survey': cmdSurvey, '/points': cmdPoints, '/quests': cmdQuests,
      '/stop': (m) => setOptOut(m, true), '/resume': (m) => setOptOut(m, false),
    },
    ownerCommands: { '/season': cmdSeason, '/announce_survey': cmdAnnounceSurvey },
    observe, onText, onCallback, store,
  });
}
