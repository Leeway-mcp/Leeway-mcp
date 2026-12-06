// Offline checks for site/break-leeway.html (the Break Leeway bug bounty page), used by check-site-claims.mjs:
//   - every reward slot (data-reward="critical|high|medium|low|pool") is either the placeholder ("… announced at launch",
//     no digits at all) or shows amounts that equal community/bounties/program.json exactly;
//   - any amount shown requires program.json to have a valid payoutWallet; a wallet shown must equal it;
//   - no "<number> $LEEWAY / USDC" anywhere else on the page (no invented numbers outside the reward slots);
//   - pledges read "coming at launch" while program.json has no pledge mechanism;
//   - the internal red-team count equals the bullets under "Found by an internal red-team review:" in CHANGELOG.md;
//   - rounds (data-round="N"): the window slot (data-round-window) is the placeholder ("… announced at launch", no digits)
//     unless community/bounty/rounds/round-N.json is committed, and then shows exactly its start and end dates; no date
//     (YYYY-MM-DD) anywhere on the page that is not the start or end of a committed round; without a committed manifest
//     the round section never says the round is live, open or paid.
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
// any other way of writing a date: never allowed on the page (only ISO dates from a committed manifest are)
const MONTHS = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const OTHER_DATES = new RegExp(`\\b(?:${MONTHS}\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?(?:,?\\s+\\d{4})?|\\d{1,2}(?:st|nd|rd|th)?\\s+${MONTHS}\\.?(?:,?\\s+\\d{4})?|\\d{1,2}/\\d{1,2}/\\d{2,4}|\\d{1,2}\\.\\d{1,2}\\.\\d{4})\\b`, 'gi');
// wording that would announce a round as running, scheduled or settled; allowed only with a committed manifest
const LIVE_WORDS = /\b(live|running|ongoing|accepting|guaranteed|open now|now open|is open|has started|started on|paid out|has been paid|was paid|(?:opens|closes|starts|ends|opened|closed|started|ended)\s+(?:on|at)\b)\b/i;
// a spelled-out amount next to a currency ("half a million $LEEWAY", "two thousand USDC"): never allowed
const WORD_AMOUNT = /\b(?:half|quarter|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|dozen|hundred|thousand|million|billion)\b(?:\s+(?:a|an|of|and)\b)?(?:\s+(?:hundred|thousand|million|billion|dozen|k|m))?\s+\$?(LEEWAY|USDC)\b/i;

export function checkBreakLeeway(html, program, changelog = null, rounds = []) {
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
    const sec = text(g.inner);
    const w = grab(g.inner, 'data-round-window');
    check(`break-leeway: ${id} window slot (data-round-window) present`, w);
    if (w) {
      const wt = text(w.inner);
      const dates = [...wt.matchAll(ISO_DATE)].map((m) => m[1]);
      if (!manifest) {
        check(`break-leeway: ${id} has no committed manifest, so its window has no numbers`, !/\d/.test(wt), wt);
        check(`break-leeway: ${id} window says dates are announced at launch`, /announced at launch/i.test(wt), wt);
      } else {
        const want = roundDates(manifest);
        check(`break-leeway: ${id} window shows exactly the committed start and end (${want.join(' → ')})`, dates.length === 2 && dates[0] === want[0] && dates[1] === want[1] && !/\d/.test(wt.replace(ISO_DATE, '')), wt);
      }
    }
    if (!manifest) check(`break-leeway: ${id} is not announced as live, open or paid before a manifest is committed`, !LIVE_WORDS.test(sec), sec.match(LIVE_WORDS)?.[0] ?? '');
  }
  const page = text(html);
  const stray = [...page.matchAll(ISO_DATE)].map((m) => m[1]).filter((d) => !allDates.has(d));
  check('break-leeway: every date on the page is the start or end of a committed round manifest', stray.length === 0, stray.join(', '));
  const other = [...page.matchAll(OTHER_DATES)].map((m) => m[0]);
  check('break-leeway: no date in another format (month names, MM/DD/YYYY, DD.MM.YYYY): only ISO dates from a committed manifest', other.length === 0, other.join(', '));
  const words = page.match(WORD_AMOUNT);
  check('break-leeway: no spelled-out amount next to $LEEWAY or USDC', !words, words?.[0] ?? '');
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
/** Why a round file is not a committed, signed manifest, or null when it is. `pub` is the pinned owner public key (base64 SPKI). */
export function roundProblem(r, sig, pub, expectedId) {
  if (!r || typeof r !== 'object') return 'not an object';
  if (r.kind !== 'security-round') return 'kind is not security-round';
  if (r.id !== expectedId) return `id ${r.id} does not match the file name`;
  for (const k of ['token', 'chainId', 'decimals', 'total', 'recipients', 'meta', 'prevManifest', 'manifest']) if (r[k] === undefined) return `missing ${k}`;
  if (!Array.isArray(r.recipients) || !r.recipients.length) return 'no recipients';
  let sum = 0n;
  for (const x of r.recipients) { if (!isAddr(x?.address) || !/^\d+$/.test(String(x?.amount))) return 'bad recipient'; sum += BigInt(x.amount); }
  if (!/^\d+$/.test(String(r.total)) || sum !== BigInt(r.total)) return 'recipients do not sum to total';
  if (typeof r.meta?.round?.start !== 'string' || typeof r.meta?.round?.end !== 'string') return 'no window';
  const { manifest, ...rest } = r;
  if (!/^[0-9a-f]{64}$/.test(String(manifest)) || sha256(canonical(rest)) !== manifest) return 'manifest does not match the content';
  const key = ownerKeyOf(pub);
  if (!key) return 'owner public key not pinned (community/bounty/config.json ownerPublicKey)';
  if (!sig || sig.alg !== 'ed25519' || sig.manifest !== manifest || typeof sig.sig !== 'string') return 'no .sig for this manifest';
  if (String(sig.publicKey).trim() !== key.export({ format: 'der', type: 'spki' }).toString('base64')) return 'the .sig names another key than the pinned owner key';
  try { if (!crypto.verify(null, Buffer.from(canonical({ kind: r.kind, id: r.id, manifest })), key, Buffer.from(sig.sig, 'base64'))) return 'the owner signature does not verify'; } catch { return 'the owner signature is malformed'; }
  return null;
}

/**
 * Committed round manifests (community/bounty/rounds/round-*.json) that are complete, self-consistent (kind, schema,
 * manifest hash) and signed by the owner public key pinned in community/bounty/config.json, in file order. Anything else
 * (an unsigned build output, a hand-written file, a .sig from another key) licenses nothing on the page.
 */
export function readRounds(root) {
  const dir = path.join(root, 'community', 'bounty', 'rounds');
  if (!fs.existsSync(dir)) return [];
  let pub = null;
  try { pub = JSON.parse(fs.readFileSync(path.join(root, 'community', 'bounty', 'config.json'), 'utf8')).ownerPublicKey ?? null; } catch { pub = null; }
  return fs.readdirSync(dir).filter((f) => /^round-\d+\.json$/.test(f)).sort().map((f) => {
    try {
      const r = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      let sig = null; try { sig = JSON.parse(fs.readFileSync(path.join(dir, `${f}.sig`), 'utf8')); } catch { sig = null; }
      return roundProblem(r, sig, pub, f.replace(/\.json$/, '')) ? null : r;
    } catch { return null; }
  }).filter(Boolean);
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
  return checkBreakLeeway(fs.readFileSync(page, 'utf8'), program, changelog, readRounds(root));
}
