// Offline checks for site/break-leeway.html (the Break Leeway bug bounty page), used by check-site-claims.mjs:
//   - every reward slot (data-reward="critical|high|medium|low|pool") is either the placeholder ("… announced at launch",
//     no digits at all) or shows amounts that equal community/bounties/program.json exactly;
//   - any amount shown requires program.json to have a valid payoutWallet; a wallet shown must equal it;
//   - no amount anywhere else on the page, in the text or in attribute values (meta / OG / twitter descriptions, alt,
//     title, aria-label): "<number> $LEEWAY", "$LEEWAY <number>", "<number> tokens", "5M+", spelled-out amounts, any
//     fiat or other-currency value, and no prize value (signed or draft) as a bare number outside the prize slots;
//   - pledges read "coming at launch" while program.json has no pledge mechanism;
//   - the internal red-team count equals the bullets under "Found by an internal red-team review:" in CHANGELOG.md;
//   - rounds (data-round="N"): the window slot (data-round-window) is the placeholder until a program with dates is signed
//     by the pinned owner key, then exactly its dates; no date in any format (ISO, month names, month + year, quarters,
//     weekdays, numeric) on the page that is not such a date; exactly one prize slot per rank (data-prize="first|second|
//     third") inside the round section, the placeholder until a signed program names the prizes, then exactly those;
//     no other data-prize* attribute anywhere; points equal the signed program (or the draft before one); the static
//     status is the pre-launch label;
//   - wording: never "live / open / running" in the static page (the page script shows the status from signed files);
//     "winners / awarded" only with a signed winners manifest; "paid out / sent" only with one and a confirmed transfer;
//   - the owner key pinned in the page (<meta name="leeway-owner-key">) equals community/bounty/config.json.
//   - every Hall of Fame credit quoted as "Found by …:" is a heading in CHANGELOG.md (credits use the changelog wording).
//   - the public list of every report (site/break-leeway/round-N-reports.json, reportsProblems): a report still open in
//     the latest release shows no summary, component, fix version or advisory; points only with a signed scoreboard,
//     adding up to it exactly (check-site-claims.mjs also checks that every release the file names is on npm).
// Pure functions, no network. Returns [{ name, ok, extra }].
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const TIERS = ['critical', 'high', 'medium', 'low'];
export const SLOTS = [...TIERS, 'pool'];
const RANKS = ['first', 'second', 'third'];
const CURRENCIES = ['LEEWAY', 'USDC'];
const MULT = '(?:k|m|b|thousand|million|billion)';
// A number (not the tail of a hex address or a version) followed by a currency; shorthand (500K, 1M, 5M+) included.
const AMOUNT = new RegExp(`(?<![\\w.,])(\\d[\\d,]*(?:\\.\\d+)?)\\s*(${MULT})?(\\+)?\\s*\\$?(LEEWAY|USDC)\\b`, 'gi');
// the other ways of writing an amount: currency first, "tokens", spelled out
// (the bare ticker is case-sensitive: "Leeway 6 issues" is the brand next to a count; "LEEWAY 5,000" is an amount)
const AMOUNT_OTHER_RE = [/\$\s?(?:LEEWAY|USDC)\s*[:=]?\s*\d/i, /\b(?:LEEWAY|USDC)\s*[:=]?\s*\d/, new RegExp(`(?<![\\w.,])\\d[\\d,.]*\\s*${MULT}?\\+?\\s*tokens?\\b`, 'i')];
const AMOUNT_OTHER = { exec: (t) => AMOUNT_OTHER_RE.map((r) => r.exec(t)).find(Boolean) ?? null };
const isAddr = (a) => /^0x[0-9a-fA-F]{40}$/.test(String(a));

const decode = (s) => s.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
const text = (html) => decode(html.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
// attribute values a reader or a crawler sees: meta / OG / twitter content, alt, title, aria-label, placeholder, value
const ATTRS = /\s(?:content|alt|title|aria-label|placeholder|value)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
export const attrText = (html) => [...html.matchAll(ATTRS)].map((m) => decode(m[1] ?? m[2] ?? '')).join(' | ');
/** Everything a reader can see: the text and the attribute values. */
const visible = (html) => `${text(html)} | ${attrText(html)}`;

/** Start / end offsets of the first element carrying `attr` (optionally ="value"), nesting aware; null when absent. */
function locate(html, attr, value) {
  const re = new RegExp(`<([a-z0-9]+)\\b[^>]*\\s${attr}${value === undefined ? '(?=[\\s=>/])' : `="${value}"`}[^>]*>`, 'i');
  const m = re.exec(html);
  if (!m) return null;
  const tag = m[1].toLowerCase();
  const tagRe = new RegExp(`<(/?)${tag}\\b[^>]*>`, 'gi');
  tagRe.lastIndex = m.index + m[0].length;
  let depth = 1; let t;
  while ((t = tagRe.exec(html))) {
    depth += t[1] ? -1 : 1;
    if (depth === 0) return { start: m.index, innerStart: m.index + m[0].length, innerEnd: t.index, end: t.index + t[0].length, open: m[0] };
  }
  return null;
}
/** The inner HTML of the first element carrying `attr`, plus the page with that element removed. */
function grab(html, attr, value) {
  const l = locate(html, attr, value);
  return l ? { inner: html.slice(l.innerStart, l.innerEnd), rest: html.slice(0, l.start) + html.slice(l.end), open: l.open } : null;
}

/** Program amount for a slot and currency, or null. */
const programAmount = (program, slot, cur) => (slot === 'pool' ? program?.pool?.[cur] : program?.tiers?.[slot]?.[cur]) ?? null;

/** Dates a signed program states (its window), YYYY-MM-DD; empty while it has no dates. */
const roundDates = (r) => [r?.meta?.round?.start, r?.meta?.round?.end].filter((d) => typeof d === 'string').map((d) => d.slice(0, 10));
const ISO_DATE = /\b(\d{4}-\d{2}-\d{2})\b/g;
export const STATUS_SOON = 'Coming soon · dates announced at launch';
// the placeholders of the round slots before a signed program states them (no digits, ever)
export const PRIZE_PLACEHOLDER = 'In the announcement · confirmed here once signed';
export const WINDOW_PLACEHOLDER = 'Start and end announced at launch';
const PLACEHOLDER_WORDS = /announced at launch|confirmed here once signed/i;
const commas = (v) => String(v).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
/**
 * The page with the Round 1 slots stated exactly as the claims check wants them: the three prize slots and the window from
 * a signed program (the placeholders without one) and the pinned owner key in <meta name="leeway-owner-key">. Used by
 * `community/bounty/round.mjs publish`, so nobody edits these slots by hand. Pure.
 */
export function setRoundSlots(html, { program = null, ownerPublicKey = null } = {}) {
  let h = html.replace(/(<meta\s+name="leeway-owner-key"\s+content=")[^"]*(")/i, `$1${ownerPublicKey ?? ''}$2`);
  for (const rank of RANKS) {
    const v = program?.prizes?.[rank];
    h = h.replace(new RegExp(`(<([a-z0-9]+)\\b[^>]*\\sdata-prize="${rank}"[^>]*>)[^<]*(</\\2>)`, 'i'), (m, open, tag, close) => `${open}${v ? `${commas(v)} $LEEWAY` : PRIZE_PLACEHOLDER}${close}`);
  }
  const dated = typeof program?.start === 'string' && typeof program?.end === 'string';
  return h.replace(/(<([a-z0-9]+)\b[^>]*\sdata-round-window(?=[\s>])[^>]*>)[^<]*(<\/\2>)/i, (m, open, tag, close) => `${open}${dated ? `${program.start.slice(0, 10)} to ${program.end.slice(0, 10)} (UTC)` : WINDOW_PLACEHOLDER}${close}`);
}
// fiat and other currencies: the contest states prizes in $LEEWAY only
const USD = new RegExp(`(?:US)?\\$\\s?\\d|\\b(?:USD|EUR|GBP|BTC|ETH)\\s?\\d|(?<![\\w.,])\\d[\\d,.]*\\s*${MULT}?\\+?\\s*(?:USD|US dollars?|dollars?|bucks|EUR|euros?|GBP|pounds?|BTC|ETH)\\b|[€£¥₿]\\s?\\d|\\d\\s?[€£¥₿]`, 'i');
// any other way of writing a date: never allowed on the page (only ISO dates of a signed program are)
const MONTHS = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const OTHER_DATES = new RegExp([
  `\\b${MONTHS}\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?(?:,?\\s+\\d{4})?\\b`, `\\b\\d{1,2}(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTHS}\\b\\.?(?:,?\\s+\\d{4})?`,
  `\\b${MONTHS}\\.?,?\\s+(?:of\\s+)?\\d{4}\\b`, `\\b\\d{1,2}/\\d{1,2}/\\d{2,4}\\b`, `\\b\\d{1,2}\\.\\d{1,2}\\.\\d{4}\\b`,
  `\\bQ[1-4]\\s*'?(?:\\d{4}|\\d{2})\\b`, `\\b(?:first|second|third|fourth|last|next)\\s+quarter\\b`, `\\bH[12]\\s+\\d{4}\\b`,
  `\\b(?:mon|tues|wednes|thurs|fri|satur|sun)day\\b`,
].join('|'), 'gi');
// wording that announces a round as live, scheduled or running: never in the static HTML (the script shows the status)
const LIVE_WORDS = /\b(live now|now live|is live|are live|goes live|went live|going live|running|ongoing|underway|accepting|guaranteed|open now|now open|is open(?!-? ?source)|are open(?!-? ?source)|opened|open for (?:reports|submissions|entries|hunters|hunting|business)|has started|have started|started on|(?:opens|closes|starts|ends|opened|closed|started|ended)\s+(?:on|at|in)\b)/i;
// wording about winners: only with a signed winners manifest
const WINNER_WORDS = /\b(winners?|winning hunters?|awarded|prize-?winning)\b/i;
// wording that says prizes were paid: only with a signed winners manifest and a confirmed transfer in the payout journal
const PAID_WORDS = /\b(paid out|payouts? (?:sent|made|done|completed?)|(?:has|have|had) been (?:paid|sent|distributed|transferred)|(?:was|were|already|now) (?:paid|sent|distributed|transferred)|prizes? (?:sent|distributed|delivered|transferred)|sent to (?:the )?(?:winners|hunters|top))\b/i;
// a spelled-out amount next to a currency ("half a million $LEEWAY", "two thousand USDC"): never allowed
const WORD_AMOUNT = /\b(?:half|quarter|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|dozen|hundred|thousand|million|billion)\b(?:\s+(?:a|an|of|and)\b)?(?:\s+(?:hundred|thousand|million|billion|dozen|k|m))?\s+(?:\$?(LEEWAY|USDC)|tokens?)\b/i;

/**
 * html: the page; program: community/bounties/program.json; rounds: [{ id, meta: { round: { start, end } }, prizes, points,
 * qualityBonusPct, winners, paid }] from signed programs (readRounds); contest: the draft community/bounty/program.json;
 * opts.ownerPublicKey: the pinned key (undefined skips the page-pin check).
 */
export function checkBreakLeeway(html, program, changelog = null, rounds = [], contest = null, opts = {}) {
  const out = [];
  const check = (name, ok, extra = '') => out.push({ name, ok: Boolean(ok), extra });
  let rest = html;
  let shown = 0;
  for (const slot of SLOTS) {
    const g = grab(rest, 'data-reward', slot);
    // the standing program's slots are optional (the page may not show them while Round 1 runs); amounts outside them fail below
    if (!g) continue;
    rest = g.rest;
    const t = text(g.inner);
    const pairs = [...t.matchAll(AMOUNT)];
    const stray = t.replace(AMOUNT, ' ');
    if (!pairs.length) {
      check(`break-leeway: "${slot}" placeholder has no numbers`, !/\d/.test(t), t);
      check(`break-leeway: "${slot}" placeholder says amounts are announced at launch`, /announced at launch/i.test(t), t);
      continue;
    }
    check(`break-leeway: "${slot}" has no number outside an amount`, !/\d/.test(stray), t);
    for (const p of pairs) {
      shown++;
      const cur = p[4].toUpperCase();
      const val = p[1].replace(/,/g, '');
      const want = programAmount(program, slot, cur);
      check(`break-leeway: "${slot}" shows ${p[1]}${p[2] || ''}${p[3] || ''} ${cur}, program.json says ${want ?? 'null'}`, !p[2] && !p[3] && /^\d+$/.test(val) && want !== null && String(want) === String(BigInt(val)), t);
    }
  }
  { const wg = grab(rest, 'data-payout-wallet'); if (wg) rest = wg.rest; }

  const programHasAmount = SLOTS.some((s) => CURRENCIES.some((c) => programAmount(program, s, c) !== null));
  if (shown || programHasAmount) check('break-leeway: program.json has a payout wallet (required once any amount exists)', isAddr(program?.payoutWallet), String(program?.payoutWallet));
  const w = grab(html, 'data-payout-wallet');
  if (w) {
    const wt = text(w.inner);
    const a = wt.match(/0x[0-9a-fA-F]{40}/)?.[0];
    if (a) check('break-leeway: payout wallet shown equals program.json', isAddr(program?.payoutWallet) && a.toLowerCase() === program.payoutWallet.toLowerCase(), a);
    else check('break-leeway: payout wallet placeholder has no numbers', !/\d/.test(wt), wt);
  }

  const pl = grab(html, 'data-pledges');
  if (pl && program?.pledges?.enabled !== true) check('break-leeway: pledges say "coming at launch" (no pledge mechanism in program.json)', /coming at launch/i.test(text(pl.inner)));

  const rt = grab(html, 'data-redteam-count');
  if (rt && changelog !== null) {
    const want = redTeamCount(changelog);
    const got = text(rt.inner);
    check('break-leeway: internal red-team count matches CHANGELOG.md', want > 0 && got === String(want), `page ${got} · changelog ${want}`);
  }
  if (changelog !== null) {
    // Credits on the page quote the changelog: a "Found by …:" quote must be one of its headings, word for word.
    const heads = new Set(changelog.split(/\r?\n/).map((l) => l.trim()).filter((l) => /^Found by [^:]+:$/.test(l)));
    const missing = [...html.matchAll(/<q>\s*(Found by [^:<]+:)/gi)].map((m) => m[1]).filter((q) => !heads.has(q));
    check('break-leeway: Hall of Fame "Found by …" credits match a CHANGELOG.md heading', missing.length === 0, missing.join('; '));
  }

  // rounds: dates and prizes only from a signed program; exactly one prize slot per rank inside each round section
  const committed = new Map((rounds || []).map((r) => [String(r?.id ?? ''), r]));
  const allDates = new Set([...committed.values()].flatMap(roundDates));
  const roundIds = [...new Set([...html.matchAll(/\sdata-round="(\d+)"/g)].map((m) => m[1]))];
  check('break-leeway: a round section (data-round="N") is present', roundIds.length > 0);
  for (const n of roundIds) {
    const loc = locate(rest, 'data-round', n);
    if (!loc) continue;
    let inner = rest.slice(loc.innerStart, loc.innerEnd);
    const id = `round-${n}`;
    const manifest = committed.get(id) ?? null;
    const dated = roundDates(manifest).length === 2;
    const w = grab(inner, 'data-round-window');
    check(`break-leeway: ${id} window slot (data-round-window) present`, w);
    if (w) {
      const wt = text(w.inner);
      const dates = [...wt.matchAll(ISO_DATE)].map((m) => m[1]);
      if (!dated) {
        check(`break-leeway: ${id} has no committed manifest, so its window has no numbers`, !/\d/.test(wt), wt);
        check(`break-leeway: ${id} window says dates are announced at launch`, PLACEHOLDER_WORDS.test(wt), wt);
      } else {
        const want = roundDates(manifest);
        check(`break-leeway: ${id} window shows exactly the committed start and end (${want.join(' → ')})`, dates.length === 2 && dates[0] === want[0] && dates[1] === want[1] && !/\d/.test(wt.replace(ISO_DATE, '')), wt);
      }
    }
    const st = grab(inner, 'data-round-status');
    check(`break-leeway: ${id} status slot (data-round-status) present`, st);
    if (st) check(`break-leeway: ${id} static status is "${STATUS_SOON}"`, text(st.inner) === STATUS_SOON, text(st.inner));
    for (const rank of RANKS) {
      const count = [...inner.matchAll(new RegExp(`\\sdata-prize="${rank}"`, 'g'))].length;
      check(`break-leeway: ${id} prize slot "${rank}" present`, count >= 1);
      if (count > 1) check(`break-leeway: ${id} has exactly one prize slot "${rank}"`, false, `${count} slots`);
      const sl = locate(inner, 'data-prize', rank);
      if (!sl) continue;
      const pt = text(inner.slice(sl.innerStart, sl.innerEnd));
      inner = inner.slice(0, sl.start) + inner.slice(sl.end);
      const want = manifest?.prizes?.[rank];
      if (!want) {
        check(`break-leeway: ${id} has no signed program, so the ${rank} prize has no numbers`, !/\d/.test(pt), pt);
        check(`break-leeway: ${id} ${rank} prize says it is announced at launch (or confirmed here once signed)`, PLACEHOLDER_WORDS.test(pt), pt);
      } else {
        const m = /^([\d,]+) \$LEEWAY$/.exec(pt);
        check(`break-leeway: ${id} ${rank} prize shows exactly the signed amount (${want} $LEEWAY)`, Boolean(m) && m[1].replace(/,/g, '') === String(want), pt);
      }
    }
    rest = rest.slice(0, loc.innerStart) + inner + rest.slice(loc.innerEnd);
  }
  const strayPrize = [...rest.matchAll(/<[^>]*\sdata-prize[\w-]*(?=[\s=>/])[^>]*>/gi)].map((m) => m[0]);
  check('break-leeway: no data-prize* attribute other than the three prize slots of a round section', strayPrize.length === 0, strayPrize.join(' '));
  const restVisible = visible(rest);
  const amounts = [...restVisible.matchAll(AMOUNT)].map((m) => m[0]);
  const other = AMOUNT_OTHER.exec(restVisible);
  check('break-leeway: no amount in $LEEWAY, USDC or tokens outside the reward slots (text and attribute values)', !amounts.length && !other, [...amounts, other?.[0]].filter(Boolean).join(', '));
  // the prize values (signed or the owner's draft) appear only in the prize slots, never as a bare number elsewhere
  const prizeValues = new Set([...committed.values()].flatMap((r) => RANKS.map((k) => r?.prizes?.[k])).concat(RANKS.map((k) => contest?.prizes?.[k])).filter((v) => v !== null && v !== undefined).map(String));
  const bare = [...restVisible.matchAll(/(?<![\w.,])\d[\d,]*(?![\w])/g)].map((m) => m[0]).filter((x) => prizeValues.has(x.replace(/,/g, '')));
  check('break-leeway: no prize value printed outside the signed prize slots', bare.length === 0, bare.join(', '));

  // points per severity and the quality bonus: the signed program of round 1 once there is one, the draft before
  const pointsSource = committed.get('round-1')?.points ? committed.get('round-1') : contest;
  if (pointsSource) {
    for (const [k, want] of [...Object.entries(pointsSource.points || {}), ['bonus', pointsSource.qualityBonusPct]]) {
      const slots = [...html.matchAll(new RegExp(`<[a-z0-9]+\\b[^>]*\\sdata-points="${k}"[^>]*>([^<]*)<`, 'gi'))].map((m) => m[1].trim());
      check(`break-leeway: points slot "${k}" present and equal to the ${pointsSource === contest ? 'draft program.json' : 'signed program'} (${want})`, slots.length > 0 && slots.every((s) => s === String(want)), slots.join(', '));
    }
  }

  // wording, dates and currencies over the whole page: text and attribute values
  const page = visible(html);
  const live = page.match(LIVE_WORDS);
  check('break-leeway: the round is not announced as live, open or paid: no live / open / running wording in the static page', !live, live?.[0] ?? '');
  const winners = [...committed.values()].some((r) => r?.winners === true);
  const paid = [...committed.values()].some((r) => r?.winners === true && r?.paid === true);
  const ww = page.match(WINNER_WORDS);
  check('break-leeway: not announced as live, open or paid: "winners" / "awarded" wording only with a signed winners manifest', !ww || winners, ww?.[0] ?? '');
  const pw = page.match(PAID_WORDS);
  check('break-leeway: not announced as live, open or paid: "paid out" / "sent" wording only with a signed winners manifest and a confirmed transfer', !pw || paid, pw?.[0] ?? '');
  const stray = [...page.matchAll(ISO_DATE)].map((m) => m[1]).filter((d) => !allDates.has(d));
  check('break-leeway: every date on the page is the start or end of a committed round manifest', stray.length === 0, stray.join(', '));
  const otherDates = [...page.matchAll(OTHER_DATES)].map((m) => m[0]);
  check('break-leeway: no date in another format (month names, month + year, quarters, weekdays, MM/DD/YYYY, DD.MM.YYYY): only ISO dates from a committed manifest', otherDates.length === 0, otherDates.join(', '));
  const words = page.match(WORD_AMOUNT);
  check('break-leeway: no spelled-out amount next to $LEEWAY, USDC or tokens', !words, words?.[0] ?? '');
  const usd = page.match(USD);
  check('break-leeway: no USD value on the page (no fiat or other currency: prizes are stated in $LEEWAY only)', !usd, usd?.[0] ?? '');
  if (opts.ownerPublicKey !== undefined) {
    const pin = /<meta\s+name="leeway-owner-key"\s+content="([^"]*)"\s*\/?>/i.exec(html)?.[1];
    check('break-leeway: the page pins the owner key (<meta name="leeway-owner-key">) exactly as community/bounty/config.json', pin !== undefined && pin === (opts.ownerPublicKey ?? ''), `page ${pin} · config ${opts.ownerPublicKey}`);
    check('break-leeway: the page has a Content-Security-Policy with script-src \'self\'', /<meta\s+http-equiv="Content-Security-Policy"\s+content="[^"]*script-src 'self'[^"]*"/i.test(html));
  }
  return out;
}

/* ---------- committed round files: accepted only when complete, consistent and signed by the pinned owner key ---------- */
export const canonical = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}` : Array.isArray(v) ? `[${v.map(canonical).join(',')}]` : JSON.stringify(v));
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
export const manifestOk = (r) => { const { manifest, ...rest } = r || {}; return /^[0-9a-f]{64}$/.test(String(manifest)) && sha256(canonical(rest)) === manifest; };
const ownerKeyOf = (b64) => {
  const s = String(b64 ?? '').trim();
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(s) || Buffer.from(s, 'base64').toString('base64') !== s) return null;
  try { const k = crypto.createPublicKey({ key: Buffer.from(s, 'base64'), format: 'der', type: 'spki' }); return k.asymmetricKeyType === 'ed25519' ? k : null; } catch { return null; }
};
export const KINDS = { program: 'security-round-program', scoreboard: 'security-round-scoreboard', winners: 'security-round' };
const GENESIS = '0'.repeat(64);
/** Why a file is not signed by the pinned owner key for this kind and round, or null when it is. `pub`: base64 SPKI. */
export function signedProblem(r, sig, pub, kind, expectedId) {
  if (!r || typeof r !== 'object') return 'not an object';
  if (r.kind !== kind) return `kind is not ${kind}`;
  if (r.id !== expectedId) return `id ${r.id} does not match the file name`;
  if (!manifestOk(r)) return 'manifest does not match the content';
  const key = ownerKeyOf(pub);
  if (!key) return 'owner public key not pinned (community/bounty/config.json ownerPublicKey)';
  if (!sig || sig.alg !== 'ed25519' || sig.manifest !== r.manifest || typeof sig.sig !== 'string') return 'no .sig for this manifest';
  if (String(sig.publicKey).trim() !== key.export({ format: 'der', type: 'spki' }).toString('base64')) return 'the .sig names another key than the pinned owner key';
  try { if (!crypto.verify(null, Buffer.from(canonical({ kind: r.kind, id: r.id, manifest: r.manifest })), key, Buffer.from(sig.sig, 'base64'))) return 'the owner signature does not verify'; } catch { return 'the owner signature is malformed'; }
  return null;
}
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const TOKENS = /^[1-9]\d{0,29}$/;
const HANDLE = /^@[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const GHSA = /^GHSA(?:-[23456789cfghjmpqrvwx]{4}){3}$/;
const SEV = ['critical', 'high', 'low', 'medium'];
const keysAre = (o, keys) => o && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).sort().join() === [...keys].sort().join();
const int = (v, min, max) => Number.isSafeInteger(v) && v >= min && v <= max;
export const hasWindow = (p) => typeof p?.start === 'string' && typeof p?.end === 'string';
/** Shape problems of a signed program (the only source of dates and prizes on the page), or null. */
export function programProblem(p) {
  // the window may still be null (prizes signed first); otherwise both ends, end after start
  if (!(p.start === null && p.end === null) && (!ISO_TIME.test(String(p.start)) || !ISO_TIME.test(String(p.end)) || !(Date.parse(p.end) > Date.parse(p.start)))) return 'window malformed';
  if (!keysAre(p.prizes, RANKS) || !RANKS.every((k) => typeof p.prizes[k] === 'string' && TOKENS.test(p.prizes[k]))) return 'prizes malformed';
  if (!(BigInt(p.prizes.first) >= BigInt(p.prizes.second) && BigInt(p.prizes.second) >= BigInt(p.prizes.third))) return 'prizes increase from first to third';
  if (!keysAre(p.points, SEV) || !SEV.every((k) => int(p.points[k], 1, 100000))) return 'points malformed';
  if (!int(p.qualityBonusPct, 0, 100)) return 'qualityBonusPct malformed';
  if (!isAddr(p.token) || !int(p.chainId, 1, 2 ** 31) || !int(p.decimals, 0, 36)) return 'token, chainId or decimals malformed';
  return null;
}
/** Problems of a signed scoreboard against its signed program, or null: the same rules as community/bounty/lib.mjs. */
export function scoreboardProblem(b, program) {
  if (!keysAre(b, ['final', 'id', 'kind', 'manifest', 'prevManifest', 'programManifest', 'reason', 'rows', 'seq', 'updatedAt'])) return 'unexpected fields in the scoreboard';
  if (!program || b.programManifest !== program.manifest) return 'not for the signed program of this round';
  if (!hasWindow(program)) return 'the signed program has no dates: no scoreboard before the window is signed';
  if (!int(b.seq, 1, 1e9) || typeof b.final !== 'boolean' || !/^[0-9a-f]{64}$/.test(String(b.prevManifest))) return 'seq, final or prevManifest malformed';
  if (!ISO_TIME.test(String(b.updatedAt))) return 'updatedAt malformed';
  if (b.final && Date.parse(b.updatedAt) < Date.parse(program.end)) return 'final before the round ended';
  if (b.reason !== null && (!b.final || b.prevManifest === GENESIS || typeof b.reason !== 'string' || !b.reason.trim() || b.reason.length > 300 || /[<>]/.test(b.reason))) return 'reason is set only on a superseding final';
  if (!Array.isArray(b.rows)) return 'rows missing';
  const seen = new Set();
  for (const [i, r] of b.rows.entries()) {
    if (!keysAre(r, ['advisories', 'counts', 'fixed', 'handle', 'pending', 'points', 'rank', 'tiebreakAt'])) return `row ${i + 1} has other fields than rank, handle, points, counts, fixed, pending, advisories, tiebreakAt`;
    if (r.rank !== i + 1 || typeof r.handle !== 'string' || !HANDLE.test(r.handle) || seen.has(r.handle.toLowerCase()) || !int(r.points, 1, 1e12)) return `row ${i + 1} malformed`;
    seen.add(r.handle.toLowerCase());
    if (!keysAre(r.counts, SEV) || !SEV.every((k) => int(r.counts[k], 0, 100000))) return `row ${i + 1} counts malformed`;
    const n = SEV.reduce((s, k) => s + r.counts[k], 0);
    const min = SEV.reduce((s, k) => s + r.counts[k] * program.points[k], 0);
    const max = SEV.reduce((s, k) => s + r.counts[k] * Math.floor((program.points[k] * (100 + program.qualityBonusPct)) / 100), 0);
    if (r.points < min || r.points > max) return `row ${i + 1}: points do not fit its counts`;
    if (!int(r.fixed, 0, n) || !int(r.pending, 0, n) || r.fixed + r.pending !== n) return `row ${i + 1} fixed / pending malformed`;
    if (!Array.isArray(r.advisories) || r.advisories.length > r.fixed || r.advisories.some((a) => typeof a !== 'string' || !GHSA.test(a))) return `row ${i + 1} lists something other than GHSA ids of fixed findings`;
    if (i > 0 && b.rows[i - 1].points < r.points) return `row ${i + 1} is out of order`;
    const tied = b.rows.some((o, j) => j !== i && o.points === r.points);
    if (tied ? !ISO_TIME.test(String(r.tiebreakAt)) : r.tiebreakAt !== null) return `row ${i + 1}: tiebreakAt is the time of a tied row only`;
    if (tied && i > 0 && b.rows[i - 1].points === r.points && b.rows[i - 1].tiebreakAt > r.tiebreakAt) return `row ${i + 1}: tie order`;
  }
  return null;
}
/** Wallets that can never receive a prize: the same set as community/bounties/security.mjs securityExcluded. */
export function excludedWallets(root) {
  const set = new Set(['0x0000000000000000000000000000000000000000', '0x000000000000000000000000000000000000dead']);
  const read = (f) => { try { return JSON.parse(fs.readFileSync(path.join(root, f), 'utf8')); } catch { return null; } };
  const bp = read('community/bounties/program.json') || {};
  const rc = read('community/rewards/config.json') || {};
  for (const a of [bp.currencies?.LEEWAY?.token, bp.currencies?.USDC?.token, bp.payoutWallet, rc.treasury, ...(bp.excludedAddresses || []), ...(rc.exclude || []).map((x) => (typeof x === 'string' ? x : x?.address))]) if (isAddr(a)) set.add(a.toLowerCase());
  return set;
}
/** Problems of a signed winners manifest against the signed program and final scoreboard, or null. */
export function winnersProblem(r, p, b, { maintainers = [], excluded = new Set() } = {}) {
  if (!p || !b || r.meta?.programManifest !== p.manifest || r.meta?.scoreboardManifest !== b.manifest || !b.final) return 'not built from the signed program and the final signed scoreboard';
  if (String(r.token).toLowerCase() !== String(p.token).toLowerCase() || r.chainId !== p.chainId || r.decimals !== p.decimals) return 'token, chainId or decimals differ from the signed program';
  if (!Array.isArray(r.recipients) || r.recipients.length !== Math.min(3, b.rows.length)) return 'recipients are not exactly the top 3 of the final scoreboard';
  const seen = new Set(); let total = 0n;
  for (const [i, x] of r.recipients.entries()) {
    const row = b.rows[i];
    if (x.handle !== row.handle || x.rank !== i + 1 || x.points !== row.points || !isAddr(x.address)) return 'recipients are not exactly the top 3 of the final scoreboard with the signed prizes';
    if (String(x.amount) !== (BigInt(p.prizes[RANKS[i]]) * 10n ** BigInt(p.decimals)).toString()) return 'recipients are not exactly the top 3 of the final scoreboard with the signed prizes';
    if (seen.has(x.address.toLowerCase())) return 'one wallet for two winners';
    seen.add(x.address.toLowerCase());
    if (excluded.has(x.address.toLowerCase())) return `recipient ${i + 1}: excluded wallet`;
    if (maintainers.includes(x.handle.toLowerCase())) return `recipient ${i + 1}: a maintainer`;
    total += BigInt(x.amount);
  }
  if (String(r.total) !== total.toString()) return 'total is not the sum of the prizes';
  if ((r.meta?.voids !== undefined || r.meta?.voidReason !== undefined) && !(/^[0-9a-f]{64}$/.test(String(r.meta.voids)) && typeof r.meta.voidReason === 'string' && r.meta.voidReason.trim())) return 'meta.voids malformed';
  return null;
}
/** Confirmed transfers of a round from the payout journal (community/rewards/payouts/security-round-<id>.jsonl). */
export function confirmedTransfers(root, id) {
  const f = path.join(root, 'community', 'rewards', 'payouts', `security-round-${id}.jsonl`);
  if (!fs.existsSync(f)) return [];
  return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((e) => e && e.status === 'confirmed').map((e) => ({ address: e.address, amount: e.amount, txHash: e.txHash }));
}
const readConfig = (root) => { try { return JSON.parse(fs.readFileSync(path.join(root, 'community', 'bounty', 'config.json'), 'utf8')); } catch { return {}; } };

/**
 * Every file in community/bounty/rounds/ named round-N-program.json, round-N-scoreboard.json or round-N.json, verified
 * against the owner public key pinned in community/bounty/config.json. Returns { programs, scoreboards, winners, sigs }
 * (Maps by round id, valid signed files only) and `problems`: one line per file that exists but is unsigned, signed by
 * another key, edited, or breaks a rule. Such a file licenses nothing, and its presence fails the claims check.
 */
export function readRoundFiles(root) {
  const out = { programs: new Map(), scoreboards: new Map(), winners: new Map(), sigs: new Map(), problems: [], pub: null };
  const dir = path.join(root, 'community', 'bounty', 'rounds');
  if (!fs.existsSync(dir)) return out;
  const conf = readConfig(root);
  out.pub = conf.ownerPublicKey ?? null;
  const maintainers = (conf.maintainers || []).map((h) => `@${String(h).replace(/^@/, '')}`.toLowerCase());
  const excluded = excludedWallets(root);
  const order = { '-program': 0, '-scoreboard': 1, '': 2 };
  const files = fs.readdirSync(dir).map((f) => /^(round-\d+)(-program|-scoreboard)?\.json$/.exec(f)).filter(Boolean).sort((a, b) => order[a[2] ?? ''] - order[b[2] ?? ''] || (a[0] < b[0] ? -1 : 1));
  for (const [f, id, suffix] of files) {
    const what = suffix === '-program' ? 'program' : suffix === '-scoreboard' ? 'scoreboard' : 'winners';
    let why = null, r = null, sig = null;
    try {
      r = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      try { sig = JSON.parse(fs.readFileSync(path.join(dir, `${f}.sig`), 'utf8')); } catch { sig = null; }
      why = signedProblem(r, sig, out.pub, KINDS[what], id);
      if (!why && what === 'program') why = programProblem(r);
      if (!why && what === 'scoreboard') why = scoreboardProblem(r, out.programs.get(id));
      if (!why && what === 'winners') why = winnersProblem(r, out.programs.get(id), out.scoreboards.get(id), { maintainers, excluded });
    } catch (e) { why = `unreadable (${e.message})`; }
    if (why) out.problems.push(`${f}: ${why}`);
    else { (what === 'program' ? out.programs : what === 'scoreboard' ? out.scoreboards : out.winners).set(id, r); out.sigs.set(`${id}:${what}`, sig); }
  }
  return out;
}

/**
 * The rounds whose program is committed and signed by the pinned owner key: the only source of dates and prizes the page
 * may state. Each entry: { id, meta: { round: { start, end } }, prizes, points, qualityBonusPct, winners, paid }.
 */
export function readRounds(root) {
  const f = readRoundFiles(root);
  return [...f.programs.values()].map((p) => ({ id: p.id, meta: { round: { start: p.start, end: p.end } }, prizes: p.prizes, points: p.points, qualityBonusPct: p.qualityBonusPct, winners: f.winners.has(p.id), paid: f.winners.has(p.id) && confirmedTransfers(root, p.id).length > 0 }));
}

/**
 * File-level checks: nothing unsigned or invalid sits in rounds/, and what the site serves (site/break-leeway/round-N.json)
 * is exactly what the signed files and the payout journal say, with nothing added.
 */
export function checkRoundFiles(root) {
  const out = [];
  const check = (name, ok, extra = '') => out.push({ name, ok: Boolean(ok), extra });
  const f = readRoundFiles(root);
  check('break-leeway: every round file in community/bounty/rounds/ is valid and signed by the pinned owner key', f.problems.length === 0, f.problems.join('; '));
  const siteDir = path.join(root, 'site', 'break-leeway');
  let serverVersion = null; try { serverVersion = JSON.parse(fs.readFileSync(path.join(root, 'server', 'package.json'), 'utf8')).version; } catch { serverVersion = null; }
  for (const name of fs.existsSync(siteDir) ? fs.readdirSync(siteDir) : []) {
    const rm = /^(round-\d+)-reports\.json$/.exec(name);
    if (rm) {
      let d = null; try { d = JSON.parse(fs.readFileSync(path.join(siteDir, name), 'utf8')); } catch { d = null; }
      const errs = d ? reportsProblems(d, { id: rm[1], program: f.programs.get(rm[1]) ?? null, scoreboard: f.scoreboards.get(rm[1]) ?? null, serverVersion }) : ['unreadable'];
      check(`break-leeway: site/break-leeway/${name} withholds every open report and its points follow the signed scoreboard`, errs.length === 0, errs.slice(0, 6).join('; '));
      continue;
    }
    const m = /^(round-\d+)\.json$/.exec(name);
    let s = null; try { s = JSON.parse(fs.readFileSync(path.join(siteDir, name), 'utf8')); } catch { s = null; }
    if (!m || !s) { check(`break-leeway: site/break-leeway/${name} is a published round file`, false, 'unexpected or unreadable file'); continue; }
    const id = m[1];
    const same = (a, b) => canonical(a ?? null) === canonical(b ?? null);
    const sigView = (x) => (x ? { alg: x.alg, publicKey: x.publicKey, manifest: x.manifest, sig: x.sig } : null);
    const w = f.winners.get(id); const p = f.programs.get(id);
    const okWinners = s.winners == null ? !w : Boolean(w) && keysAre(s.winners, ['doc', 'manifest', 'paid', 'scoreboardManifest', 'winners']) && s.winners.manifest === w.manifest && s.winners.scoreboardManifest === w.meta.scoreboardManifest && same(s.winners.doc, w)
      && Array.isArray(s.winners.winners) && s.winners.winners.length === w.recipients.length
      && s.winners.winners.every((x, i) => keysAre(x, ['handle', 'points', 'prize', 'rank', 'wallet']) && x.handle === w.recipients[i].handle && x.rank === w.recipients[i].rank && x.points === w.recipients[i].points && x.wallet === w.recipients[i].address && x.prize === p?.prizes?.[RANKS[i]])
      && same(s.winners.paid, confirmedTransfers(root, id));
    const okSigs = keysAre(s.sigs, ['program', 'scoreboard', 'winners']) && same(s.sigs.program, sigView(f.sigs.get(`${id}:program`))) && same(s.sigs.scoreboard, sigView(f.sigs.get(`${id}:scoreboard`))) && same(s.sigs.winners, sigView(f.sigs.get(`${id}:winners`)));
    check(`break-leeway: site/break-leeway/${name} shows exactly the signed program, scoreboard and winners of ${id}`, keysAre(s, ['id', 'ownerPublicKey', 'program', 'scoreboard', 'sigs', 'winners']) && s.id === id && same(s.program, p) && same(s.scoreboard, f.scoreboards.get(id)) && okWinners && okSigs && (f.pub ? s.ownerPublicKey === f.pub : false));
  }
  return out;
}

/* ---------- the public list of every report of a round (site/break-leeway/round-N-reports.json) ---------- */
// Built by community/bounty/reports.mjs from a private source. Disclosure rule (docs/BREAK_LEEWAY.md, sections 4 and 7):
// nothing about a report whose bug is still open in the latest npm release is published, only its number, time, hunter,
// verdict, severity, points, duplicate link and status. Title-like summaries, components, fix versions and advisory links
// appear only on public rows: fixed in a published release, not a bug, or out of scope with nothing exploitable open.
// Points are shown only once a signed scoreboard exists, and then they add up exactly to it.
export const REPORTS_KIND = 'security-round-reports';
const REPORT_KEYS = ['advisory', 'component', 'duplicateOf', 'fixedIn', 'handle', 'inWindow', 'n', 'points', 'public', 'reportedAt', 'severity', 'status', 'summary', 'verdict'];
export const REPORT_COMPONENTS = ['Guard', 'server', 'Firewall', 'site', 'community'];
export const REPORT_VERDICTS = ['valid', 'partial', 'duplicate', 'invalid', 'out-of-scope'];
export const REPORT_STATUSES = ['fixed', 'fix-in-progress', 'not-a-bug', 'out-of-scope'];
const REPORT_SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'];
const SEMVER = /^(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})$/;
/** -1, 0 or 1 for two x.y.z versions (no pre-releases). */
export const semverCmp = (a, b) => { const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1; return 0; };
/**
 * Problems of a published reports file, [] when it holds. `program` and `scoreboard`: the signed files of the round (or
 * null); `serverVersion`: server/package.json (the latest release named may not be newer than the code). Pure.
 */
export function reportsProblems(doc, { id, program = null, scoreboard = null, serverVersion = null } = {}) {
  const errs = [];
  if (!keysAre(doc, ['id', 'kind', 'latestRelease', 'reports', 'scoreboardManifest'])) return ['a reports file has exactly the fields id, kind, latestRelease, reports, scoreboardManifest'];
  if (doc.kind !== REPORTS_KIND || (id !== undefined && doc.id !== id)) errs.push(`kind must be ${REPORTS_KIND} and id ${id}`);
  if (!SEMVER.test(String(doc.latestRelease))) errs.push('latestRelease must be an x.y.z version');
  else if (serverVersion && SEMVER.test(serverVersion) && semverCmp(doc.latestRelease, serverVersion) > 0) errs.push(`latestRelease ${doc.latestRelease} is newer than server/package.json ${serverVersion}`);
  if (!Array.isArray(doc.reports) || !doc.reports.length) return [...errs, 'reports must be a non-empty array'];
  // points come with a signed scoreboard only, and add up exactly to it
  if (doc.scoreboardManifest === null) { if (scoreboard) errs.push(`the round has a signed scoreboard (${String(scoreboard.manifest).slice(0, 12)}…): rebuild the reports file (node community/bounty/reports.mjs build) so its points follow it`); }
  else if (!scoreboard || doc.scoreboardManifest !== scoreboard.manifest) errs.push('scoreboardManifest is not the committed signed scoreboard of the round');
  const byN = new Map();
  const sums = new Map();
  doc.reports.forEach((r, i) => {
    const who = `report ${r?.n ?? i + 1}`;
    if (!keysAre(r, REPORT_KEYS)) { errs.push(`${who}: a row has exactly the fields ${REPORT_KEYS.join(', ')}`); return; }
    if (!int(r.n, 1, 100000) || byN.has(r.n) || (i > 0 && doc.reports[i - 1].n >= r.n)) errs.push(`${who}: numbers are unique and in order`);
    byN.set(r.n, r);
    if (!ISO_TIME.test(String(r.reportedAt))) errs.push(`${who}: reportedAt must be an ISO UTC time`);
    else if (i > 0 && doc.reports[i - 1].reportedAt > r.reportedAt) errs.push(`${who}: reports are in the order they were opened`);
    if (typeof r.handle !== 'string' || !HANDLE.test(r.handle)) errs.push(`${who}: handle must be a GitHub handle`);
    if (typeof r.inWindow !== 'boolean') errs.push(`${who}: inWindow must be true or false`);
    else if (hasWindow(program) && ISO_TIME.test(String(r.reportedAt)) && r.inWindow !== (r.reportedAt >= program.start && r.reportedAt < program.end)) errs.push(`${who}: inWindow does not match the signed window`);
    if (!REPORT_VERDICTS.includes(r.verdict)) errs.push(`${who}: verdict must be one of ${REPORT_VERDICTS.join(', ')}`);
    if (!REPORT_SEVERITIES.includes(r.severity)) errs.push(`${who}: severity must be one of ${REPORT_SEVERITIES.join(', ')}`);
    if (!REPORT_STATUSES.includes(r.status)) errs.push(`${who}: status must be one of ${REPORT_STATUSES.join(', ')}`);
    const want = r.verdict === 'invalid' ? ['not-a-bug'] : r.verdict === 'out-of-scope' ? ['out-of-scope'] : ['fixed', 'fix-in-progress'];
    if (!want.includes(r.status)) errs.push(`${who}: a ${r.verdict} report has status ${want.join(' or ')}`);
    if (typeof r.public !== 'boolean') errs.push(`${who}: public must be true or false`);
    if (r.verdict === 'duplicate' ? !int(r.duplicateOf, 1, 100000) : r.duplicateOf !== null) errs.push(`${who}: duplicateOf is the number of an earlier report, on duplicates only`);
    // the disclosure rule
    if (r.public === false) {
      if (r.component !== null || r.summary !== null || r.fixedIn !== null || r.advisory !== null) errs.push(`${who}: a withheld row has no component, summary, fix version or advisory`);
      if (r.status === 'fixed') errs.push(`${who}: a fixed row is public (or it is not fixed in a published release yet)`);
    } else if (r.public === true) {
      if (!REPORT_COMPONENTS.includes(r.component)) errs.push(`${who}: component must be one of ${REPORT_COMPONENTS.join(', ')}`);
      if (typeof r.summary !== 'string' || r.summary.length < 10 || r.summary.length > 200 || /[<>]|https?:|www\./i.test(r.summary)) errs.push(`${who}: summary is one plain line, 10 to 200 characters, no markup or links`);
      if (r.fixedIn !== null && (!SEMVER.test(String(r.fixedIn)) || !SEMVER.test(String(doc.latestRelease)) || semverCmp(r.fixedIn, doc.latestRelease) > 0)) errs.push(`${who}: fixedIn ${r.fixedIn} is not a release at or before latestRelease ${doc.latestRelease}`);
      if (['valid', 'partial', 'duplicate'].includes(r.verdict) && (r.status !== 'fixed' || r.fixedIn === null)) errs.push(`${who}: a valid report is public only once its fix is in a published release (status fixed, fixedIn set)`);
      if (r.verdict === 'invalid' && r.fixedIn !== null) errs.push(`${who}: a report that is not a bug has no fix version`);
      if (r.advisory !== null && !GHSA.test(String(r.advisory))) errs.push(`${who}: advisory is a GHSA id or null`);
    }
    if (r.points !== null && !int(r.points, 0, 1e6)) errs.push(`${who}: points must be a whole number or null`);
    if (doc.scoreboardManifest === null && r.points !== null) errs.push(`${who}: points are shown only once a signed scoreboard exists`);
    if (int(r.points, 1, 1e6)) {
      if (!['valid', 'partial'].includes(r.verdict) || r.inWindow !== true) errs.push(`${who}: only a valid report from the window scores`);
      if (typeof r.handle === 'string') sums.set(r.handle.toLowerCase(), (sums.get(r.handle.toLowerCase()) ?? 0) + r.points);
    }
  });
  for (const r of doc.reports) {
    if (r?.verdict !== 'duplicate' || !int(r.duplicateOf, 1, 100000)) continue;
    const o = byN.get(r.duplicateOf);
    if (!o || o.n === r.n || o.reportedAt > r.reportedAt) errs.push(`report ${r.n}: duplicateOf ${r.duplicateOf} is not an earlier report`);
    else if (r.public === true && o.public !== true) errs.push(`report ${r.n}: a duplicate is public only when the report it duplicates is`);
  }
  if (doc.scoreboardManifest !== null && scoreboard && doc.scoreboardManifest === scoreboard.manifest) {
    const board = new Map(scoreboard.rows.map((x) => [x.handle.toLowerCase(), x.points]));
    const off = [...new Set([...board.keys(), ...sums.keys()])].filter((h) => board.get(h) !== sums.get(h));
    if (off.length) errs.push(`the points per hunter do not add up to the signed scoreboard (${off.map((h) => `${h}: ${sums.get(h) ?? 0} vs ${board.get(h) ?? 0}`).join(', ')})`);
  }
  return errs;
}
/** The releases a published reports file relies on (latestRelease and every public fixedIn): each must be on npm. */
export function reportsReleases(root) {
  const dir = path.join(root, 'site', 'break-leeway');
  const out = [];
  for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    if (!/^round-\d+-reports\.json$/.test(name)) continue;
    let d = null; try { d = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')); } catch { d = null; }
    const versions = new Set([d?.latestRelease, ...(Array.isArray(d?.reports) ? d.reports.filter((r) => r?.public === true).map((r) => r.fixedIn) : [])].filter((v) => typeof v === 'string'));
    out.push({ file: `site/break-leeway/${name}`, versions: [...versions].sort(semverCmp) });
  }
  return out;
}

/** Bullets under every "Found by an internal red-team review:" heading in the changelog. */
export function redTeamCount(changelog) {
  let n = 0; let on = false;
  for (const line of changelog.split(/\r?\n/)) {
    if (/^Found by an internal red-team review:\s*$/.test(line)) { on = true; continue; }
    if (on && /^- /.test(line)) n++;
    else if (on) on = false;
  }
  return n;
}

/** Reads the files from the repo root and runs the checks. */
export function checkBreakLeewayFiles(root) {
  const page = path.join(root, 'site', 'break-leeway.html');
  if (!fs.existsSync(page)) return [];
  const program = JSON.parse(fs.readFileSync(path.join(root, 'community', 'bounties', 'program.json'), 'utf8'));
  const changelog = fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8');
  let contest = null;
  try { contest = JSON.parse(fs.readFileSync(path.join(root, 'community', 'bounty', 'program.json'), 'utf8')); } catch { contest = null; }
  return [...checkBreakLeeway(fs.readFileSync(page, 'utf8'), program, changelog, readRounds(root), contest, { ownerPublicKey: readConfig(root).ownerPublicKey ?? null }), ...checkRoundFiles(root)];
}
