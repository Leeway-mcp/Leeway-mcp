// Crew Pass claims for check-site-claims.mjs (offline, no network). The crew pages may only show what
// community/crew/config.json says:
//   - every data-crew slot on site/crew.html (and site/crew/join.html) matches the config:
//       threshold  "<n> $LEEWAY" (whole tokens, thousands separators); while thresholdTokens is null: no digit at all
//       window     "<windowHours> hours"        grace      "<graceHours> hours"
//       free-tier  "1 wallet on 1 chain"        crew-tier  "up to 10 wallets"
//       bot        "@<botUsername>" linking to https://t.me/<botUsername>; while null: "announced at launch", no link
//   - no amount of $LEEWAY (or "tokens") anywhere else on the crew pages: a threshold appears only in its slots;
//   - no "yield", "earn…", "return(s)", APY, APR or "passive income" in the pages' text or in crew/join.js strings;
//   - no crew chat and no polls (owner decision: both are parked);
//   - the anti-phishing sentence on both pages; join.html loads no external script and has no inline script or handler;
//   - the sitemap lists crew.html;
//   - launch labels follow config.launched (one switch): every data-crew="launch-*" slot on crew.html, token.html,
//     index.html, rewards.html and docs.html
//     shows the "coming soon" text while it is false and the "live" text once it is true (applyLaunch() rewrites them:
//     node server/scripts/crew-claims.mjs --apply-launch); no Crew Pass "coming soon" text outside those slots;
//   - privacy.html#crew promises the alert-text retention the store enforces (community/crew/lib/store.mjs
//     RETENTION.alertDays, read as text), says what Wallet Watch sends where (chain RPCs, GoPlus, prices), and the
//     join-link retention ("deleted within two hours") holds for the store's numbers (10 min + codeKeepMs + the hourly
//     job < 2 h);
//   - the bot's /privacy (community/crew/bot.mjs PRIVACY_LINES, read as text) states the same facts as privacy.html#crew;
//   - exclusions: while community/supply/excluded.json is empty, the crew page does not claim team or treasury
//     wallets are excluded; it says the owner publishes excluded addresses in that file (red team J L9);
//   - Wallet Watch never promises "known drainers": it says "spenders flagged by GoPlus or on the Leeway blocklist";
//   - the anti-phishing box shows the full $LEEWAY contract address with an explorer link.
// checkCrew() returns [name, ok, extra] rows so it can be tested without touching the real files.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ANTI_PHISHING = 'Leeway never asks you to send tokens, approve tokens or sign a transaction to join. Only one sign-in message.';
export const BANNED = /\b(yield\w*|earn(?:s|ed|ing|ings)?|returns?|APY|APR|passive income)\b/i;
const NO_CHAT_POLLS = /\b(chat|chats|polls?|vot(?:e|es|ing))\b/i;
export const AMOUNT = /(?<![\w.,])(\d[\d,]*(?:\.\d+)?)\s*(k|m|b|thousand|million|billion)?\s*(\$?LEEWAY|tokens?)\b/gi;
const BOT_RE = /^[A-Za-z][A-Za-z0-9_]{3,30}bot$/i;

const decode = (s) => s.replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
export const textOf = (html) => decode(String(html).replace(/<script\b[\s\S]*?<\/script>/gi, ' ').replace(/<style\b[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
const mainOf = (html) => { const m = /<main\b[^>]*>([\s\S]*?)<\/main>/i.exec(html || ''); return m ? m[1] : ''; };
const fmt = (whole) => String(whole).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

/** Every element carrying data-crew="name": [{ open, inner, start, end }] (nesting-aware close tag). */
export function slots(html, name) {
  const out = [];
  const re = new RegExp(`<([a-z0-9]+)\\b[^>]*\\sdata-crew="${name}"[^>]*>`, 'gi');
  let m;
  while ((m = re.exec(html))) {
    const tag = m[1].toLowerCase();
    const tagRe = new RegExp(`<(/?)${tag}\\b[^>]*>`, 'gi');
    tagRe.lastIndex = m.index + m[0].length;
    let depth = 1; let t; let end = -1; let innerEnd = -1;
    while ((t = tagRe.exec(html))) { depth += t[1] ? -1 : 1; if (depth === 0) { innerEnd = t.index; end = t.index + t[0].length; break; } }
    if (end < 0) { out.push({ open: m[0], inner: null, start: m.index, end: m.index + m[0].length }); continue; }
    out.push({ open: m[0], inner: html.slice(m.index + m[0].length, innerEnd), start: m.index, end });
  }
  return out;
}
const without = (html, list) => { let s = html; for (const x of [...list].sort((a, b) => b.start - a.start)) s = s.slice(0, x.start) + s.slice(x.end); return s; };

/** String literals of a script, comments skipped (comments are not shown to people). */
export function jsStrings(src) {
  const out = []; let i = 0;
  while (i < src.length) {
    const c = src[i]; const n = src[i + 1];
    if (c === '/' && n === '/') { const j = src.indexOf('\n', i); if (j < 0) break; i = j; continue; }
    if (c === '/' && n === '*') { const j = src.indexOf('*/', i + 2); if (j < 0) break; i = j + 2; continue; }
    if (c === '"' || c === "'" || c === '`') {
      let j = i + 1; let s = '';
      while (j < src.length && src[j] !== c) { if (src[j] === '\\') { s += src[j + 1] ?? ''; j += 2; continue; } s += src[j]; j++; }
      out.push(s); i = j + 1; continue;
    }
    i++;
  }
  return out;
}

/** RETENTION = Object.freeze({ alertDays: 7, ... }) in community/crew/lib/store.mjs, parsed without importing it. */
export function parseAlertDays(src) {
  const block = /RETENTION\s*=\s*Object\.freeze\(\{([^}]*)\}\)/.exec(String(src || ''))?.[1];
  const m = block && /alertDays:\s*(\d+)/.exec(block);
  return m ? Number(m[1]) : null;
}

/** The two texts of each launch slot: [while launched is false, once it is true]. */
export const LAUNCH_SLOTS = Object.freeze({
  'launch-hero': ['<em class="st st--soon cw-hero-st" data-crew="launch-hero">Beta · coming soon</em>', '<em class="st st--live cw-hero-st" data-crew="launch-hero">Beta · live</em>'],
  'launch-watch': ['<em class="st st--soon" data-crew="launch-watch">Coming soon</em>', '<em class="st st--live" data-crew="launch-watch">Live</em>'],
  'launch-terms': ['<span data-crew="launch-terms">Crew Pass is in beta and coming soon</span>', '<span data-crew="launch-terms">Crew Pass is live, in beta</span>'],
  'launch-token': ['<em class="st st--soon" data-crew="launch-token">Coming soon</em>', '<em class="st st--live" data-crew="launch-token">Live</em>'],
  'launch-roadmap': ['<span data-crew="launch-roadmap">Beta, coming soon</span>', '<span data-crew="launch-roadmap">Beta, live</span>'],
  'launch-rewards': ['<span data-crew="launch-rewards">beta, coming soon</span>', '<span data-crew="launch-rewards">beta, live</span>'],
  'launch-docs': ['<span data-crew="launch-docs">Coming soon</span>', '<span data-crew="launch-docs">Live, in beta</span>'],
});
/** Pages with launch slots, and which slots each must carry. */
export const LAUNCH_PAGES = Object.freeze({
  'site/crew.html': ['launch-hero', 'launch-watch', 'launch-terms'], 'site/token.html': ['launch-token'],
  'site/index.html': ['launch-roadmap'], 'site/rewards.html': ['launch-rewards'], 'site/docs.html': ['launch-docs'],
});
/** Crew Pass status text outside the switch that would go stale at launch ("coming soon", "no dates yet"). */
export const STALE_LAUNCH = /Crew Pass[^.]{0,120}\b(coming soon|launching soon|no dates yet)\b|\bno dates yet\b|Crew Pass · soon/i;
/** Rewrites every launch slot of a page for config.launched. */
export function applyLaunch(html, launched) {
  let out = String(html);
  for (const [name, pair] of Object.entries(LAUNCH_SLOTS)) out = out.replace(new RegExp(`<(em|span)\\b[^>]*data-crew="${name}"[^>]*>[^<]*</\\1>`, 'g'), pair[launched ? 1 : 0]);
  return out;
}
export const TOKEN_ADDRESS = '0x5Be29Ba60B02e87E50c50b7A75b28Cba204AB986';
/** Key facts both privacy texts must state (bot /privacy and privacy.html#crew), as patterns over plain text. */
export const PRIVACY_FACTS = Object.freeze([
  ['your language', /your language/i],
  ['Telegram user id', /Telegram user id/i], ['the wallets you link', /wallets you link/i], ['Watch memory: up to 50 addresses', /up to 50 addresses/i],
  ['90 days', /90 days/i], ['the last ETH balance', /last ETH balance/i], ['the time Telegram reported a block', /blocked the bot/i],
  ['the @username or first name with the join link', /@?username or first name/i], ['join links deleted within two hours', /deleted within two hours/i],
  ['the nonce names the wallet', /names the wallet you connected/i], ['the holding cache of Transfer logs', /Transfer logs of your linked wallets/i],
  ['the audit log, one year', /audit log[^.]*one year/i], ['never published', /never published/i], ['no IP address stored', /IP address/i],
  ['GoPlus for spenders and counterparties', /GoPlus[\s\S]{0,200}(counterpart|recipient)/i], ['/delete', /\/delete/],
]);

export function checkCrew({ config, crewHtml, joinHtml, joinJs, sitemap, tokenHtml, privacyHtml = null, storeSrc = null, botSrc = null, excludedJson = null, indexHtml = null, rewardsHtml = null, giveawayHtml = null, docsHtml = null }) {
  const rows = [];
  const add = (name, ok, extra = '') => rows.push([name, Boolean(ok), extra]);
  const t = config?.thresholdTokens ?? null;
  add('crew config: thresholdTokens is null (not open yet) or a whole number', t === null || /^[1-9]\d{0,15}$/.test(String(t)), String(t));
  const wh = config?.windowHours ?? 72; const gh = config?.graceHours ?? 48;
  add('crew config: grace is shorter than the holding window', typeof wh === 'number' && typeof gh === 'number' && gh >= 0 && gh < wh, `${gh} / ${wh}`);
  const bot = config?.botUsername ?? null;
  add('crew config: botUsername is null or a Telegram bot username', bot === null || BOT_RE.test(String(bot)), String(bot));
  const free = config?.freeTier || { wallets: 1, chains: 1 }; const crewN = config?.crewTier?.wallets ?? 10;

  const pages = [['crew.html', crewHtml || ''], ['crew/join.html', joinHtml || '']];
  const want = {
    threshold: t === null ? null : `${fmt(t)} $LEEWAY`, window: `${wh} hours`, grace: `${gh} hours`,
    'free-tier': `${plural(free.wallets, 'wallet')} on ${plural(free.chains, 'chain')}`, 'crew-tier': `up to ${plural(crewN, 'wallet')}`,
  };
  for (const name of Object.keys(want)) {
    const list = slots(crewHtml || '', name).concat(slots(joinHtml || '', name));
    add(`crew.html: has a data-crew="${name}" slot`, slots(crewHtml || '', name).length > 0);
    const bad = list.map((x) => textOf(x.inner ?? '')).filter((s) => (want[name] === null ? /\d/.test(s) : s !== want[name]));
    add(want[name] === null ? `crew pages: no threshold number while config.thresholdTokens is null (data-crew="${name}")` : `crew pages: data-crew="${name}" shows exactly "${want[name]}" (config)`, bad.length === 0, bad.join(' | '));
  }
  const botSlots = [];
  for (const [, html] of pages) botSlots.push(...slots(html, 'bot'));
  add('crew.html: has a data-crew="bot" slot', slots(crewHtml || '', 'bot').length > 0);
  if (bot === null) {
    const bad = botSlots.filter((x) => /@|t\.me\//i.test(x.open + (x.inner ?? '')) || !/announced at launch/i.test(textOf(x.inner ?? '')));
    add('crew pages: no bot handle while config.botUsername is null ("announced at launch")', bad.length === 0, bad.map((x) => textOf(x.inner ?? '')).join(' | '));
  } else {
    const bad = botSlots.filter((x) => textOf(x.inner ?? '') !== `@${bot}` || !x.open.includes(`href="https://t.me/${bot}"`));
    add(`crew pages: every data-crew="bot" slot shows @${bot} and links to https://t.me/${bot}`, bad.length === 0, bad.map((x) => textOf(x.inner ?? '')).join(' | '));
  }
  for (const [file, html] of pages) {
    const other = [...html.matchAll(/t\.me\/([A-Za-z0-9_]+)/g)].map((m) => m[1]).filter((h) => /bot$/i.test(h) && (!bot || h.toLowerCase() !== String(bot).toLowerCase()));
    add(`${file}: links no other bot`, other.length === 0, other.join(', '));
    const main = mainOf(html);
    const outside = textOf(without(main, slots(main, 'threshold')));
    const amounts = [...outside.matchAll(AMOUNT)].map((m) => m[0]);
    add(`${file}: no $LEEWAY amount outside the threshold slots`, amounts.length === 0, amounts.join(' | '));
    const text = textOf(main);
    const banned = BANNED.exec(text);
    add(`${file}: no "yield", "earn", "returns" (or APY, APR, passive income)`, !banned, banned ? `"${banned[0]}" in …${text.slice(Math.max(0, banned.index - 40), banned.index + 40)}…` : '');
    const cp = NO_CHAT_POLLS.exec(text);
    add(`${file}: no crew chat and no polls (owner decision)`, !cp, cp ? `"${cp[0]}"` : '');
    add(`${file}: shows the anti-phishing sentence`, text.includes(ANTI_PHISHING));
  }
  const strings = jsStrings(joinJs || '').join('\n');
  const bj = BANNED.exec(strings);
  add('crew/join.js: no "yield", "earn", "returns" in its texts', !bj, bj ? `"${bj[0]}"` : '');
  const cj = NO_CHAT_POLLS.exec(strings);
  add('crew/join.js: no chat or polls in its texts', !cj, cj ? `"${cj[0]}"` : '');
  const scripts = [...(joinHtml || '').matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  const external = scripts.filter((m) => /\bsrc\s*=\s*["']?(?:https?:)?\/\//i.test(m[1]));
  const inline = scripts.filter((m) => !/\bsrc\s*=/.test(m[1]) && m[2].trim());
  add('crew/join.html: no external scripts', external.length === 0, external.map((m) => m[1]).join(' | '));
  add('crew/join.html: no inline scripts (CSP-friendly)', inline.length === 0);
  add('crew/join.html: no inline event handlers', !/<[^>]+\son[a-z]+\s*=/i.test(joinHtml || ''));
  add('crew/join.html: a Content-Security-Policy with script-src \'self\' and no unsafe-inline', /http-equiv="Content-Security-Policy"[^>]*script-src 'self'/.test(joinHtml || '') && !/unsafe-inline|unsafe-eval/.test(joinHtml || ''));
  add('sitemap.xml lists https://leeway.icu/crew.html', (sitemap || '').includes('<loc>https://leeway.icu/crew.html</loc>'));
  const launched = config?.launched === true;
  add('crew config: launched is true or false (the one launch switch)', config?.launched === undefined || typeof config.launched === 'boolean', String(config?.launched));
  const launchPages = [['crew.html', crewHtml || '', LAUNCH_PAGES['site/crew.html']], ['token.html', tokenHtml || '', LAUNCH_PAGES['site/token.html']]];
  if (indexHtml !== null) launchPages.push(['index.html', indexHtml, LAUNCH_PAGES['site/index.html']]);
  if (rewardsHtml !== null) launchPages.push(['rewards.html', rewardsHtml, LAUNCH_PAGES['site/rewards.html']]);
  if (docsHtml !== null) launchPages.push(['docs.html', docsHtml, LAUNCH_PAGES['site/docs.html']]);
  for (const [file, html, names] of launchPages) {
    for (const name of names) {
      const found = slots(html, name);
      const want = LAUNCH_SLOTS[name][launched ? 1 : 0];
      add(`${file}: data-crew="${name}" shows the ${launched ? 'live' : 'coming soon'} label (config.launched = ${launched})`, found.length > 0 && found.every((x) => html.slice(x.start, x.end) === want), found.map((x) => html.slice(x.start, x.end)).join(' | ') || 'no slot');
    }
  }
  // no Crew Pass status text outside the switch: it must read true before and after launched flips
  for (const [file, html] of [['token.html', tokenHtml], ['index.html', indexHtml], ['rewards.html', rewardsHtml], ['giveaway.html', giveawayHtml], ['docs.html', docsHtml]]) {
    if (html === null || html === undefined) continue;
    let rest = String(html);
    for (const name of Object.keys(LAUNCH_SLOTS)) rest = without(rest, slots(rest, name));
    rest = rest.replace(/<meta name="description" content="([^"]*)"/g, ' $1 ');
    const hit = STALE_LAUNCH.exec(textOf(rest));
    add(`${file}: no Crew Pass "coming soon" / "no dates yet" text outside the launch switch`, !hit, hit ? hit[0] : '');
  }
  add('token.html: the Crew Pass line carries the launch slot', /Crew Pass[^<]*<\/b>\s*<em [^>]*data-crew="launch-token"/.test(tokenHtml || ''));
  const crewText = textOf(mainOf(crewHtml || ''));
  add('crew.html: no "known drainers" promise; says "spenders flagged by GoPlus or on the Leeway blocklist"', !/known drainers/i.test(crewText) && /spenders flagged by GoPlus or on the Leeway blocklist/.test(crewText));
  add(`crew.html: the anti-phishing box shows the full $LEEWAY contract address (${TOKEN_ADDRESS}) with an explorer link`, (crewHtml || '').includes(`>${TOKEN_ADDRESS}<`) && new RegExp(`href="https://[^"]+/(?:address|token)/${TOKEN_ADDRESS}"`, 'i').test(crewHtml || ''));
  if (excludedJson !== null) {
    const empty = !Array.isArray(excludedJson?.addresses) || excludedJson.addresses.length === 0;
    if (empty) add('crew.html: while community/supply/excluded.json is empty, no claim that team or treasury wallets are excluded; it says the owner publishes excluded addresses there', !/(team|treasury)[^.]*(addresses|wallets)?[^.]*(are|is) (never|not) eligible|Not eligible[^.]*\b(team|treasury)\b/i.test(crewText) && /owner publishes excluded addresses in community\/supply\/excluded\.json/.test(crewText));
  }
  if (privacyHtml !== null && storeSrc !== null) {
    const days = parseAlertDays(storeSrc);
    const crewPart = textOf(/<h2 id="crew">([\s\S]*?)(?=<h2\b)/.exec(privacyHtml)?.[1] || '');
    add('crew store: RETENTION.alertDays is readable', Number.isInteger(days) && days > 0, String(days));
    add(`privacy.html#crew: "Alert texts are kept at most ${days} days" (store RETENTION.alertDays)`, crewPart.includes(`Alert texts are kept at most ${days} days`), crewPart ? '' : 'no <h2 id="crew"> section');
    add('privacy.html#crew: says what Wallet Watch sends (chain RPCs, GoPlus, DefiLlama and CoinGecko)', /Wallet Watch/.test(crewPart) && /GoPlus/.test(crewPart) && /DefiLlama/.test(crewPart) && /CoinGecko/.test(crewPart) && /base-rpc\.publicnode\.com/.test(crewPart));
    // join links: valid codeTtlMinutes, deleted by the hourly job codeKeepMs after expiry: worst case under two hours
    const keep = /codeKeepMs:\s*(\d+)\s*\*\s*60_000/.exec(String(storeSrc))?.[1]; const every = /RETENTION_EVERY_MS\s*=\s*3600_000/.test(String(storeSrc)) ? 60 : null;
    const ttl = Number(config?.codeTtlMinutes ?? 10);
    add('privacy.html#crew: "deleted within two hours" holds for join links and nonces (code TTL + codeKeepMs + the hourly job < 120 min)', keep !== undefined && every !== null && ttl + Number(keep) + every < 120 && /deleted within two hours/.test(crewPart), `${ttl} + ${keep} + ${every}`);
    if (botSrc !== null) {
      const bot = (/PRIVACY_LINES\s*=\s*Object\.freeze\(\[([\s\S]*?)\]\)/.exec(botSrc)?.[1] || '').replace(/\$\{RETENTION\.alertDays\}/g, String(days));
      const botText = jsStrings(bot).join(' ').replace(/<[^>]+>/g, ' ');
      const missing = PRIVACY_FACTS.filter(([, re]) => !re.test(botText) || !re.test(crewPart)).map(([n]) => `${n}${re2(botText, crewPart, n)}`);
      add('bot /privacy and privacy.html#crew state the same facts (Watch memory, last ETH balance, blocked time, username with the join link, nonce wallet, holding cache, audit log, GoPlus, /delete)', missing.length === 0 && !/Nothing else/.test(botText), missing.join('; '));
    }
    // agent alerts (M4): the relay keeps text at most RETENTION.alertDays and replay hashes as long (lib/alerts.mjs)
    const alertsPart = textOf(/<h3>Agent alerts<\/h3>([\s\S]*?)(?=<h[23]\b)/.exec(privacyHtml)?.[1] || '');
    add(`privacy.html#crew: an "Agent alerts" part that matches the relay (secret never stored, text deleted on delivery, at most ${days} days, body hashes ${days} days, the burn payment record kept)`,
      /secret is never stored/.test(alertsPart) && /deleted as soon as Telegram accepts it/.test(alertsPart) && alertsPart.includes(`kept at most ${days} days`) && alertsPart.includes(`hashes of received bodies (not the text) are kept for ${days} days`) && /payment record/.test(alertsPart) && /does not remove it/.test(alertsPart), alertsPart ? '' : 'no <h3>Agent alerts</h3>');
    // agent profiles (M5): public by design, and the privacy text says exactly what is published
    const profilesPart = textOf(/<h3>Agent profiles \(public by design\)<\/h3>([\s\S]*?)(?=<h[23]\b)/.exec(privacyHtml)?.[1] || '');
    add('privacy.html#crew: "Agent profiles (public by design)" says what is published (names, key fingerprint, the statement as signed, only disclosed fields, never the Telegram id) and that /delete removes it',
      /only the fields you chose to disclose/.test(profilesPart) && /fingerprint/.test(profilesPart) && /Telegram id/.test(profilesPart) && /\/delete/.test(profilesPart), profilesPart ? '' : 'no <h3>Agent profiles (public by design)</h3>');
  }
  return rows;
}

const re2 = (bot, page, name) => { const f = PRIVACY_FACTS.find(([n]) => n === name)[1]; return ` (bot ${f.test(bot) ? 'ok' : 'missing'}, page ${f.test(page) ? 'ok' : 'missing'})`; };

export function readCrewFiles(root) {
  const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
  return {
    config: JSON.parse(read('community/crew/config.json')),
    crewHtml: read('site/crew.html'), joinHtml: read('site/crew/join.html'), joinJs: read('site/crew/join.js'),
    sitemap: read('site/sitemap.xml'), tokenHtml: read('site/token.html'),
    privacyHtml: read('site/privacy.html'), storeSrc: read('community/crew/lib/store.mjs'), botSrc: read('community/crew/bot.mjs'),
    indexHtml: read('site/index.html'), rewardsHtml: read('site/rewards.html'), giveawayHtml: read('site/giveaway.html'),
    docsHtml: read('site/docs.html'),
    excludedJson: JSON.parse(read('community/supply/excluded.json')),
  };
}

// node server/scripts/crew-claims.mjs --apply-launch : rewrite the launch labels on every page in LAUNCH_PAGES from
// community/crew/config.json "launched" (the one switch), then run check-site-claims. Paths come from fileURLToPath,
// so a checkout under a path with spaces works. Exit 1 with "nothing rewritten" when no label changed.
const SELF = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === SELF && process.argv.includes('--apply-launch')) {
  const root = path.resolve(path.dirname(SELF), '../..');
  const launched = JSON.parse(fs.readFileSync(path.join(root, 'community/crew/config.json'), 'utf8')).launched === true;
  let changed = 0;
  for (const f of Object.keys(LAUNCH_PAGES)) {
    const p = path.join(root, f);
    const before = fs.readFileSync(p, 'utf8');
    const after = applyLaunch(before, launched);
    if (after !== before) { fs.writeFileSync(p, after); changed++; console.log(`${f}: launch labels set for launched = ${launched}`); }
  }
  if (!changed) { console.error(`nothing rewritten: every launch label already matches launched = ${launched}`); process.exit(1); }
}
