// Offline checks for site/break-leeway.html (the Break Leeway bug bounty page), used by check-site-claims.mjs:
//   - every reward slot (data-reward="critical|high|medium|low|pool") is either the placeholder ("… announced at launch",
//     no digits at all) or shows amounts that equal community/bounties/program.json exactly;
//   - any amount shown requires program.json to have a valid payoutWallet; a wallet shown must equal it;
//   - no "<number> $LEEWAY / USDC" anywhere else on the page (no invented numbers outside the reward slots);
//   - pledges read "coming at launch" while program.json has no pledge mechanism;
//   - the internal red-team count equals the bullets under "Found by an internal red-team review:" in CHANGELOG.md;
//   - rounds (data-round="N"): the window slot (data-round-window) is the placeholder ("… announced at launch", no digits)
//     unless community/bounty/rounds/round-N-program.json is committed, signed by the pinned owner key and has dates, and
//     then shows exactly its start and end dates; no date (YYYY-MM-DD) anywhere on the page that is not the start or end of
//     such a program; without one the round section never says the round is live, open or paid. The three prize slots
//     show "announced at launch" until a signed program names the prizes (it may do so before the dates), then exactly
//     those amounts; the points equal community/bounty/program.json; the static status is the pre-launch label; no USD
//     value anywhere on the page.
// Pure functions, no network. Returns [{ name, ok, extra }].
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const TIERS = ['critical', 'high', 'medium', 'low'];
export const SLOTS = [...TIERS, 'pool'];
const CURRENCIES = ['LEEWAY', 'USDC'];
// A number (not the tail of a hex address or a version) directly followed by a currency.
// Shorthand (500K, 1M, 2 million) is matched too, so it can never pass as a placeholder or slip in elsewhere.
const AMOUNT = /(?<![\w.,])(\d[\d,]*(?:\.\d+)?)\s*(k|m|b|thousand|million|billion)?\s*\$?(LEEWAY|USDC)\b/gi;
const isAddr = (a) => /^0x[0-9a-fA-F]{40}$/.test(String(a));

const text = (html) => html.replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();

/** The inner HTML of the first element carrying `attr` (optionally ="value"), plus the page with that element removed. */
function grab(html, attr, value) {
  const re = new RegExp(`<([a-z0-9]+)\\b[^>]*\\s${attr}${value === undefined ? '' : `="${value}"`}[^>]*>`, 'i');
  const m = re.exec(html);
  if (!m) return null;
  const tag = m[1].toLowerCase();
  // walk to the matching close tag (same tag name, nesting aware)
  const tagRe = new RegExp(`<(/?)${tag}\\b[^>]*>`, 'gi');
  tagRe.lastIndex = m.index + m[0].length;
  let depth = 1; let t;
  while ((t = tagRe.exec(html))) {
    depth += t[1] ? -1 : 1;
    if (depth === 0) return { inner: html.slice(m.index + m[0].length, t.index), rest: html.slice(0, m.index) + html.slice(t.index + t[0].length) };
  }
  return null;
}

/** Program amount for a slot and currency, or null. */
const programAmount = (program, slot, cur) => (slot === 'pool' ? program?.pool?.[cur] : program?.tiers?.[slot]?.[cur]) ?? null;

/** Dates a committed round manifest states (its window), YYYY-MM-DD. */
const roundDates = (r) => [r?.meta?.round?.start, r?.meta?.round?.end].filter((d) => typeof d === 'string').map((d) => d.slice(0, 10));
const ISO_DATE = /\b(\d{4}-\d{2}-\d{2})\b/g;
export const STATUS_SOON = 'Coming soon · dates announced at launch';
// a value in US dollars: the contest states prizes in $LEEWAY only ("$5,000", "5,000 USD", "US$ 5k")
const USD = /(?:US)?\$\s?\d|\b\d[\d,.]*\s*(?:k|m)?\s*(?:USD|US dollars?|dollars?)\b/i;
// any other way of writing a date: never allowed on the page (only ISO dates from a committed manifest are)
const MONTHS = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const OTHER_DATES = new RegExp(`\\b(?:${MONTHS}\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?(?:,?\\s+\\d{4})?|\\d{1,2}(?:st|nd|rd|th)?\\s+${MONTHS}\\.?(?:,?\\s+\\d{4})?|\\d{1,2}/\\d{1,2}/\\d{2,4}|\\d{1,2}\\.\\d{1,2}\\.\\d{4})\\b`, 'gi');
// wording that would announce a round as running, scheduled or settled; allowed only with a committed manifest
const LIVE_WORDS = /\b(live|running|ongoing|accepting|guaranteed|open now|now open|is open|has started|started on|paid out|has been paid|was paid|(?:opens|closes|starts|ends|opened|closed|started|ended)\s+(?:on|at)\b)\b/i;
// a spelled-out amount next to a currency ("half a million $LEEWAY", "two thousand USDC"): never allowed
const WORD_AMOUNT = /\b(?:half|quarter|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|dozen|hundred|thousand|million|billion)\b(?:\s+(?:a|an|of|and)\b)?(?:\s+(?:hundred|thousand|million|billion|dozen|k|m))?\s+\$?(LEEWAY|USDC)\b/i;

export function checkBreakLeeway(html, program, changelog = null, rounds = [], contest = null) {
  const out = [];
  const check = (name, ok, extra = '') => out.push({ name, ok: Boolean(ok), extra });
  let rest = html;
  let shown = 0;
  for (const slot of SLOTS) {
    const g = grab(rest, 'data-reward', slot);
    check(`break-leeway: reward slot "${slot}" present`, g, g ? '' : 'missing data-reward element');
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
      const cur = p[3].toUpperCase();
      const val = p[1].replace(/,/g, '');
      const want = programAmount(program, slot, cur);
      check(`break-leeway: "${slot}" shows ${p[1]}${p[2] || ''} ${cur}, program.json says ${want ?? 'null'}`, !p[2] && /^\d+$/.test(val) && want !== null && String(want) === String(BigInt(val)), t);
    }
  }
  { const wg = grab(rest, 'data-payout-wallet'); if (wg) rest = wg.rest; }
  // the three contest prizes have slots of their own (checked per round below)
  for (let g = grab(rest, 'data-prize'); g; g = grab(rest, 'data-prize')) rest = g.rest;
  check('break-leeway: no amount in $LEEWAY or USDC outside the reward slots', ![...text(rest).matchAll(AMOUNT)].length, [...text(rest).matchAll(AMOUNT)].map((m) => m[0]).join(', '));

  const programHasAmount = SLOTS.some((s) => CURRENCIES.some((c) => programAmount(program, s, c) !== null));
  if (shown || programHasAmount) check('break-leeway: program.json has a payout wallet (required once any amount exists)', isAddr(program?.payoutWallet), String(program?.payoutWallet));
  const w = grab(html, 'data-payout-wallet');
  check('break-leeway: payout wallet slot present', w);
  if (w) {
    const wt = text(w.inner);
    const a = wt.match(/0x[0-9a-fA-F]{40}/)?.[0];
    if (a) check('break-leeway: payout wallet shown equals program.json', isAddr(program?.payoutWallet) && a.toLowerCase() === program.payoutWallet.toLowerCase(), a);
    else check('break-leeway: payout wallet placeholder has no numbers', !/\d/.test(wt), wt);
  }

  const pl = grab(html, 'data-pledges');
  check('break-leeway: pledges section present', pl);
  if (pl && program?.pledges?.enabled !== true) check('break-leeway: pledges say "coming at launch" (no pledge mechanism in program.json)', /coming at launch/i.test(text(pl.inner)));

  const rt = grab(html, 'data-redteam-count');
  if (rt && changelog !== null) {
    const want = redTeamCount(changelog);
    const got = text(rt.inner);
    check('break-leeway: internal red-team count matches CHANGELOG.md', want > 0 && got === String(want), `page ${got} · changelog ${want}`);
  }

  // rounds: dates only from a committed, signed manifest
  const committed = new Map((rounds || []).map((r) => [String(r?.id ?? ''), r]));
  const allDates = new Set([...committed.values()].flatMap(roundDates));
  const roundIds = [...new Set([...html.matchAll(/\sdata-round="(\d+)"/g)].map((m) => m[1]))];
  check('break-leeway: a round section (data-round="N") is present', roundIds.length > 0);
  for (const n of roundIds) {
    const g = grab(html, 'data-round', n);
    if (!g) continue;
    const id = `round-${n}`;
    const manifest = committed.get(id) ?? null;
    // dates come only from a signed program that has them (the owner may sign the prizes first)
    const dated = roundDates(manifest).length === 2;
    const sec = text(g.inner);
    const w = grab(g.inner, 'data-round-window');
    check(`break-leeway: ${id} window slot (data-round-window) present`, w);
    if (w) {
      const wt = text(w.inner);
      const dates = [...wt.matchAll(ISO_DATE)].map((m) => m[1]);
      if (!dated) {
        check(`break-leeway: ${id} has no committed manifest, so its window has no numbers`, !/\d/.test(wt), wt);
        check(`break-leeway: ${id} window says dates are announced at launch`, /announced at launch/i.test(wt), wt);
      } else {
        const want = roundDates(manifest);
        check(`break-leeway: ${id} window shows exactly the committed start and end (${want.join(' → ')})`, dates.length === 2 && dates[0] === want[0] && dates[1] === want[1] && !/\d/.test(wt.replace(ISO_DATE, '')), wt);
      }
    }
    if (!dated) check(`break-leeway: ${id} is not announced as live, open or paid before a manifest is committed`, !LIVE_WORDS.test(sec), sec.match(LIVE_WORDS)?.[0] ?? '');
    // the status label in the HTML is always the pre-launch one; the page script changes it only from the published, signed files
    const st = grab(g.inner, 'data-round-status');
    check(`break-leeway: ${id} status slot (data-round-status) present`, st);
    if (st) check(`break-leeway: ${id} static status is "${STATUS_SOON}"`, text(st.inner) === STATUS_SOON, text(st.inner));
    // prizes: placeholders until a signed program names them, then exactly its three amounts
    for (const rank of ['first', 'second', 'third']) {
      const p = grab(g.inner, 'data-prize', rank);
      check(`break-leeway: ${id} prize slot "${rank}" present`, p);
      if (!p) continue;
      const pt = text(p.inner);
      const want = manifest?.prizes?.[rank];
      if (!want) {
        check(`break-leeway: ${id} has no signed program, so the ${rank} prize has no numbers`, !/\d/.test(pt), pt);
        check(`break-leeway: ${id} ${rank} prize says it is announced at launch`, /announced at launch/i.test(pt), pt);
      } else {
        const m = /^([\d,]+) \$LEEWAY$/.exec(pt);
        check(`break-leeway: ${id} ${rank} prize shows exactly the signed amount (${want} $LEEWAY)`, Boolean(m) && m[1].replace(/,/g, '') === String(want), pt);
      }
    }
  }
  // points per severity and the quality bonus: exactly community/bounty/program.json
  if (contest) {
    for (const [k, want] of [...Object.entries(contest.points || {}), ['bonus', contest.qualityBonusPct]]) {
      const slots = [...html.matchAll(new RegExp(`<[a-z0-9]+\\b[^>]*\\sdata-points="${k}"[^>]*>([^<]*)<`, 'gi'))].map((m) => m[1].trim());
      check(`break-leeway: points slot "${k}" present and equal to program.json (${want})`, slots.length > 0 && slots.every((s) => s === String(want)), slots.join(', '));
    }
  }
  const page = text(html);
  const stray = [...page.matchAll(ISO_DATE)].map((m) => m[1]).filter((d) => !allDates.has(d));
  check('break-leeway: every date on the page is the start or end of a committed round manifest', stray.length === 0, stray.join(', '));
  const other = [...page.matchAll(OTHER_DATES)].map((m) => m[0]);
  check('break-leeway: no date in another format (month names, MM/DD/YYYY, DD.MM.YYYY): only ISO dates from a committed manifest', other.length === 0, other.join(', '));
  const words = page.match(WORD_AMOUNT);
  check('break-leeway: no spelled-out amount next to $LEEWAY or USDC', !words, words?.[0] ?? '');
  const usd = page.match(USD);
  check('break-leeway: no USD value on the page (prizes are stated in $LEEWAY only)', !usd, usd?.[0] ?? '');
  return out;
}

/* ---------- committed round manifests: accepted only when complete, consistent and signed by the pinned owner key ---------- */
const canonical = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}` : Array.isArray(v) ? `[${v.map(canonical).join(',')}]` : JSON.stringify(v));
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const ownerKeyOf = (b64) => {
  const s = String(b64 ?? '').trim();
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(s) || Buffer.from(s, 'base64').toString('base64') !== s) return null;
  try { const k = crypto.createPublicKey({ key: Buffer.from(s, 'base64'), format: 'der', type: 'spki' }); return k.asymmetricKeyType === 'ed25519' ? k : null; } catch { return null; }
};
const KINDS = { program: 'security-round-program', scoreboard: 'security-round-scoreboard', winners: 'security-round' };
/** Why a file is not signed by the pinned owner key for this kind and round, or null when it is. `pub`: base64 SPKI. */
export function signedProblem(r, sig, pub, kind, expectedId) {
  if (!r || typeof r !== 'object') return 'not an object';
  if (r.kind !== kind) return `kind is not ${kind}`;
  if (r.id !== expectedId) return `id ${r.id} does not match the file name`;
  const { manifest, ...rest } = r;
  if (!/^[0-9a-f]{64}$/.test(String(manifest)) || sha256(canonical(rest)) !== manifest) return 'manifest does not match the content';
  const key = ownerKeyOf(pub);
  if (!key) return 'owner public key not pinned (community/bounty/config.json ownerPublicKey)';
  if (!sig || sig.alg !== 'ed25519' || sig.manifest !== manifest || typeof sig.sig !== 'string') return 'no .sig for this manifest';
  if (String(sig.publicKey).trim() !== key.export({ format: 'der', type: 'spki' }).toString('base64')) return 'the .sig names another key than the pinned owner key';
  try { if (!crypto.verify(null, Buffer.from(canonical({ kind: r.kind, id: r.id, manifest })), key, Buffer.from(sig.sig, 'base64'))) return 'the owner signature does not verify'; } catch { return 'the owner signature is malformed'; }
  return null;
}
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const TOKENS = /^[1-9]\d{0,29}$/;
const HANDLE = /^@[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const GHSA = /^GHSA(?:-[23456789cfghjmpqrvwx]{4}){3}$/;
const SEV = ['critical', 'high', 'low', 'medium'];
const keysAre = (o, keys) => o && typeof o === 'object' && Object.keys(o).sort().join() === [...keys].sort().join();
/** Shape problems of a signed program (the only source of dates and prizes on the page), or null. */
export function programProblem(p) {
  // the window may still be null (prizes signed first); otherwise both ends, end after start
  if (!(p.start === null && p.end === null) && (!ISO_TIME.test(String(p.start)) || !ISO_TIME.test(String(p.end)) || !(Date.parse(p.end) > Date.parse(p.start)))) return 'window malformed';
  if (!keysAre(p.prizes, ['first', 'second', 'third']) || !['first', 'second', 'third'].every((k) => typeof p.prizes[k] === 'string' && TOKENS.test(p.prizes[k]))) return 'prizes malformed';
  if (!keysAre(p.points, SEV) || !SEV.every((k) => Number.isSafeInteger(p.points[k]) && p.points[k] > 0)) return 'points malformed';
  return null;
}
/** Shape and redaction problems of a signed scoreboard, or null: a row carries standings only, never anything about a finding. */
export function scoreboardProblem(b, program) {
  if (!keysAre(b, ['final', 'id', 'kind', 'manifest', 'prevManifest', 'programManifest', 'rows', 'seq', 'updatedAt'])) return 'unexpected fields in the scoreboard';
  if (!program || b.programManifest !== program.manifest) return 'not for the signed program of this round';
  if (typeof program.start !== 'string' || typeof program.end !== 'string') return 'the signed program has no dates: no scoreboard before the window is signed';
  if (!Array.isArray(b.rows)) return 'rows missing';
  for (const [i, r] of b.rows.entries()) {
    if (!keysAre(r, ['advisories', 'counts', 'fixed', 'handle', 'pending', 'points', 'rank'])) return `row ${i + 1} has other fields than rank, handle, points, counts, fixed, pending, advisories`;
    if (r.rank !== i + 1 || typeof r.handle !== 'string' || !HANDLE.test(r.handle) || !Number.isSafeInteger(r.points) || r.points < 1) return `row ${i + 1} malformed`;
    if (!keysAre(r.counts, SEV) || !SEV.every((k) => Number.isSafeInteger(r.counts[k]) && r.counts[k] >= 0)) return `row ${i + 1} counts malformed`;
    if (!Number.isSafeInteger(r.fixed) || !Number.isSafeInteger(r.pending) || r.fixed < 0 || r.pending < 0) return `row ${i + 1} fixed / pending malformed`;
    if (!Array.isArray(r.advisories) || r.advisories.length > r.fixed || r.advisories.some((a) => typeof a !== 'string' || !GHSA.test(a))) return `row ${i + 1} lists something other than GHSA ids of fixed findings`;
    if (i > 0 && b.rows[i - 1].points < r.points) return `row ${i + 1} is out of order`;
  }
  return null;
}

/**
 * Every file in community/bounty/rounds/ named round-N-program.json, round-N-scoreboard.json or round-N.json, verified
 * against the owner public key pinned in community/bounty/config.json. Returns { programs, scoreboards, winners } (Maps by
 * round id, valid signed files only) and `problems`: one line per file that exists but is unsigned, signed by another key,
 * edited, or malformed. Such a file licenses nothing, and its presence fails the claims check.
 */
export function readRoundFiles(root) {
  const out = { programs: new Map(), scoreboards: new Map(), winners: new Map(), problems: [], pub: null };
  const dir = path.join(root, 'community', 'bounty', 'rounds');
  if (!fs.existsSync(dir)) return out;
  try { out.pub = JSON.parse(fs.readFileSync(path.join(root, 'community', 'bounty', 'config.json'), 'utf8')).ownerPublicKey ?? null; } catch { out.pub = null; }
  const files = fs.readdirSync(dir).map((f) => /^(round-\d+)(-program|-scoreboard)?\.json$/.exec(f)).filter(Boolean).sort((a, b) => (a[2] === '-program' ? -1 : 0) - (b[2] === '-program' ? -1 : 0) || (a[0] < b[0] ? -1 : 1));
  for (const [f, id, suffix] of files) {
    const what = suffix === '-program' ? 'program' : suffix === '-scoreboard' ? 'scoreboard' : 'winners';
    let why = null, r = null;
    try {
      r = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      let sig = null; try { sig = JSON.parse(fs.readFileSync(path.join(dir, `${f}.sig`), 'utf8')); } catch { sig = null; }
      why = signedProblem(r, sig, out.pub, KINDS[what], id);
      if (!why && what === 'program') why = programProblem(r);
      if (!why && what === 'scoreboard') why = scoreboardProblem(r, out.programs.get(id));
      if (!why && what === 'winners') {
        const p = out.programs.get(id), b = out.scoreboards.get(id);
        if (!p || !b || r.meta?.programManifest !== p.manifest || r.meta?.scoreboardManifest !== b.manifest || !b.final) why = 'not built from the signed program and the final signed scoreboard';
        else if (!Array.isArray(r.recipients) || r.recipients.length !== Math.min(3, b.rows.length) || r.recipients.some((x, i) => x.handle !== b.rows[i].handle || x.rank !== i + 1 || !isAddr(x.address) || String(x.amount) !== (BigInt(p.prizes[['first', 'second', 'third'][i]]) * 10n ** BigInt(r.decimals)).toString())) why = 'recipients are not exactly the top 3 of the final scoreboard with the signed prizes';
      }
    } catch (e) { why = `unreadable (${e.message})`; }
    if (why) out.problems.push(`${f}: ${why}`);
    else (what === 'program' ? out.programs : what === 'scoreboard' ? out.scoreboards : out.winners).set(id, r);
  }
  return out;
}

/**
 * The rounds whose program is committed and signed by the pinned owner key: the only source of dates and prizes the page
 * may state. Each entry: { id, meta: { round: { start, end } }, prizes }.
 */
export function readRounds(root) {
  return [...readRoundFiles(root).programs.values()].map((p) => ({ id: p.id, meta: { round: { start: p.start, end: p.end } }, prizes: p.prizes }));
}

/**
 * File-level checks: nothing unsigned or invalid sits in rounds/, and what the site serves (site/break-leeway/round-N.json)
 * is byte-for-byte what the signed files say.
 */
export function checkRoundFiles(root) {
  const out = [];
  const check = (name, ok, extra = '') => out.push({ name, ok: Boolean(ok), extra });
  const f = readRoundFiles(root);
  check('break-leeway: every round file in community/bounty/rounds/ is valid and signed by the pinned owner key', f.problems.length === 0, f.problems.join('; '));
  const siteDir = path.join(root, 'site', 'break-leeway');
  for (const name of fs.existsSync(siteDir) ? fs.readdirSync(siteDir).filter((x) => x.endsWith('.json')) : []) {
    const m = /^(round-\d+)\.json$/.exec(name);
    let s = null; try { s = JSON.parse(fs.readFileSync(path.join(siteDir, name), 'utf8')); } catch { s = null; }
    if (!m || !s) { check(`break-leeway: site/break-leeway/${name} is a published round file`, false, 'unexpected or unreadable file'); continue; }
    const id = m[1];
    const same = (a, b) => canonical(a ?? null) === canonical(b ?? null);
    const w = f.winners.get(id);
    const okWinners = s.winners == null ? !w : Boolean(w) && s.winners.manifest === w.manifest && Array.isArray(s.winners.winners) && s.winners.winners.length === w.recipients.length
      && s.winners.winners.every((x, i) => x.handle === w.recipients[i].handle && x.rank === w.recipients[i].rank && x.wallet === w.recipients[i].address && x.prize === f.programs.get(id)?.prizes?.[['first', 'second', 'third'][i]]);
    check(`break-leeway: site/break-leeway/${name} shows exactly the signed program, scoreboard and winners of ${id}`, s.id === id && same(s.program, f.programs.get(id)) && same(s.scoreboard, f.scoreboards.get(id)) && okWinners && (f.pub ? s.ownerPublicKey === f.pub : false));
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
  return [...checkBreakLeeway(fs.readFileSync(page, 'utf8'), program, changelog, readRounds(root), contest), ...checkRoundFiles(root)];
}
