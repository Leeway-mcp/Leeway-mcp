// Crew Pass M5 test (offline): "Guarded by Leeway" agent profiles from Leeway Verified statements.
// Statement checks with verified-core (valid, forged, tampered, expired, from the future, too long, malformed, issuer
// key shown); names (format, denylist with brand, impersonation and digit-swap spellings, reserved paths); the bot flow
// with a fake Telegram (pasted JSON, a .json document, the two-step draft); crew-only and at most 3 per member; the
// moderation queue (owner-only /queue /approve /reject /takedown, notices to the member); the published files
// (profile JSON without wallet salts, badge SVG with a status colour and no member text); renewals (same key and text:
// live; changed text: back to review; another key or agent: refused); the hourly refresh (badge turns expired, expired
// submissions dropped, stray files removed); /profile delete and /delete removing files and records; the browser and
// the bot running the same verifier copy.
import fs from 'node:fs';
import path from 'node:path';
import { BADGE_STATES, PROFILE_LIMITS, badgeSvg, checkStatement, freeTextOf, loadDenylist, nameProblem, statusOf } from '../lib/profiles.mjs';
import { OWNER, makeChecker, makeOwnerKey, makeWorld, payloadFor, sign, statement } from './m45-world.mjs';

const t = makeChecker('crew agent profiles (M5)');
const { check } = t;
const ROOT = path.resolve(import.meta.dirname, '../../..');
const DAY = 86400_000;
const NOW = Date.parse('2027-01-20T12:00:00Z');
const keyA = makeOwnerKey();
const keyB = makeOwnerKey();

/* ================= the same verifier in the bot and the browser ================= */
{
  const core = fs.readFileSync(path.join(ROOT, 'server/src/verified-core.js'), 'utf8');
  const site = fs.readFileSync(path.join(ROOT, 'site/js/verified-core.js'), 'utf8');
  check('site/js/verified-core.js is the generated copy of server/src/verified-core.js (the page and the bot verify with the same code)', site === '// GENERATED from server/src/verified-core.js by `npm run sync-site`. Do not edit here.\n' + core);
}

/* ================= statement checks ================= */
{
  const good = statement(keyA, NOW);
  let r = await checkStatement(JSON.stringify(good), { now: NOW });
  check('a valid statement passes: format, signature, time, consistency; the issuer key fingerprint is returned', r.ok && r.fingerprint === keyA.fingerprint && r.expiresAt === Date.parse(good.payload.expires_at) && /Agent research is guarded/.test(r.summary));
  const withSalts = { ...good, disclosures: { wallets: [{ address: '0x' + '12'.repeat(20), salt: 'ab'.repeat(16) }] } };
  r = await checkStatement(withSalts, { now: NOW });
  check('wallet salts (disclosures) are dropped: they are for a counterparty, never for a public page', r.ok && !('disclosures' in r.env));
  const tampered = JSON.parse(JSON.stringify(good)); tampered.payload.limits.daily_usd = 5000; tampered.payload.limits.hard_cap_usd = 5000; tampered.payload.approval.denied_above_usd = 5000;
  r = await checkStatement(tampered, { now: NOW });
  check('a tampered statement (limits raised after signing) is refused: the signature does not verify', !r.ok && /signature does not verify/.test(r.error));
  const forged = statement(keyB, NOW); forged.payload.issuer = good.payload.issuer; forged.signature.public_key = good.payload.issuer.public_key;
  r = await checkStatement(forged, { now: NOW });
  check('a forged statement (signed by key B, claiming key A) is refused', !r.ok && /signature does not verify/.test(r.error));
  r = await checkStatement(statement(keyA, NOW, { days: -1 }), { now: NOW });
  check('an expired statement is refused ("expired at ...", issue a fresh one)', !r.ok && /expired at/.test(r.error) && /verified issue/.test(r.error));
  r = await checkStatement(sign(payloadFor(keyA, { issuedAt: NOW + 2 * DAY, expiresAt: NOW + 5 * DAY }), keyA), { now: NOW });
  check('a statement issued in the future is refused', !r.ok && /future/.test(r.error));
  r = await checkStatement(sign(payloadFor(keyA, { issuedAt: NOW - DAY, expiresAt: NOW + 100 * DAY }), keyA), { now: NOW });
  check('a statement valid for more than 90 days is refused', !r.ok && /90 days/.test(r.error));
  r = await checkStatement('{"payload": {"type": "something.else"}}', { now: NOW });
  check('a malformed statement is refused with the format problems', !r.ok && /Not a Leeway Verified v0 statement/.test(r.error));
  r = await checkStatement('not json', { now: NOW });
  check('not JSON is refused', !r.ok && /not JSON/.test(r.error));
  r = await checkStatement('x'.repeat(PROFILE_LIMITS.statementMaxBytes + 1), { now: NOW });
  check('a statement over 64 KB is refused', !r.ok && /64 KB/.test(r.error));
  const inconsistent = sign({ ...payloadFor(keyA, { issuedAt: NOW - 3600_000, expiresAt: NOW + DAY }), approval: { mode: 'above-micro-allowance', required_above_usd: 1, denied_above_usd: 900, owner_signature_required: true, channels: ['owner-key-cli'] } }, keyA);
  r = await checkStatement(inconsistent, { now: NOW });
  check('a statement that contradicts itself (approval ceiling differs from the hard cap) is refused', !r.ok && /contradicts itself/.test(r.error));
  r = await checkStatement(statement(keyB, NOW), { now: NOW, pinnedKey: keyA.fingerprint });
  check('with a pinned key (renewals), a statement from another key is refused', !r.ok && /another key/.test(r.error));
  check('statusOf: verified / expired / invalid', statusOf({ checks: [{ id: 'time', status: 'pass' }] }) === 'verified' && statusOf({ checks: [{ id: 'time', status: 'fail', detail: 'expired at 2027-01-01T00:00:00.000Z' }] }) === 'expired' && statusOf({ checks: [{ id: 'signature', status: 'fail', detail: 'x' }, { id: 'time', status: 'fail', detail: 'expired at x' }] }) === 'invalid');
  const a = freeTextOf(statement(keyA, NOW).payload); const b = freeTextOf(statement(keyA, NOW + DAY, { seq: 99 }).payload); const c = freeTextOf(statement(keyA, NOW, { channels: ['telegram'] }).payload);
  check('freeTextOf: a renewal with new times, id and ledger head keeps the same text; changed approval channels do not', JSON.stringify(a) === JSON.stringify(b) && JSON.stringify(a) !== JSON.stringify(c));
}

/* ================= names ================= */
{
  const deny = loadDenylist();
  const ok = (s, n) => nameProblem(s, n, deny) === null;
  check('valid names pass (slug a-z0-9-, display name plain English)', ok('research-agent', 'Research Agent') && ok('acme-buyer-2', "Acme's Buyer (EU)") && ok('abc', 'Ab'));
  check('slug format: too short, uppercase, leading or double hyphen, other characters are refused', !ok('ab', 'Ab') && !ok('Research', 'Research') && !ok('-agent', 'Agent') && !ok('my--agent', 'Agent') && !ok('agent_1', 'Agent') && !ok('a'.repeat(33), 'Agent'));
  check('display names: no HTML, no look-alike letters from other scripts, no double spaces, a letter required', !ok('good-one', '<script>x</script>') && !ok('good-one', 'Rеsearch') && !ok('good-one', 'Two  Spaces') && !ok('good-one', '1234') && !ok('good-one', 'x'.repeat(41)));
  check('brands and projects are refused anywhere in the name (coinbase, metamask, leeway, robinhood)', !ok('coinbase-agent', 'Agent') && !ok('my-agent', 'MetaMask Helper') && !ok('leeway-bot', 'Bot') && !ok('rh-agent', 'Robinhood Trader'));
  check('digit-for-letter and separator tricks are caught (c01nbase, l33way, coin-base)', !ok('c01nbase-bot', 'Bot') && !ok('l33way', 'Agent') && !ok('coin-base-agent', 'Agent'));
  check('impersonation words are refused (official, support, verified, admin, airdrop) and people (vitalik, elon)', !ok('official-agent', 'Agent') && !ok('my-agent', 'Leeway-free Support Desk') && !ok('verified-bot', 'Bot') && !ok('admin', 'Admin') && !ok('my-agent', 'Airdrop Finder') && !ok('vitalik-agent', 'Agent') && !ok('my-agent', 'Elon Helper'));
  check('reserved paths are refused (badge, index, api, new)', !ok('badge', 'Badge Bot') && !ok('index', 'Index') && !ok('new', 'New Agent'));
  check('innocent words containing a short word are not refused (database, keystone, safely)', ok('database-agent', 'Database Agent') && ok('keystone', 'Keystone') && ok('safely-shopping', 'Safely Shopping'));
}

/* ================= badge ================= */
{
  const v = badgeSvg('verified'); const e = badgeSvg('expired'); const i = badgeSvg('invalid'); const x = badgeSvg('<script>');
  check('badge: "Guarded by Leeway · verified" SVG with the green status colour', v.startsWith('<svg xmlns="http://www.w3.org/2000/svg"') && v.trim().endsWith('</svg>') && v.includes('Guarded by Leeway') && />verified</.test(v) && v.includes(BADGE_STATES.verified) && v.includes('aria-label="Guarded by Leeway · verified"'));
  check('badge: expired is grey, invalid is red, an unknown status falls back to invalid', e.includes(BADGE_STATES.expired) && />expired</.test(e) && i.includes(BADGE_STATES.invalid) && x === i);
  check('badge: no script, no external reference, fixed texts only', ![v, e, i].some((s) => /<script|href=|xlink|javascript:|<foreignObject/i.test(s)));
}

/* ================= the bot flow ================= */
const w = await makeWorld();
const M = 8001; const OTHER = 8002; const NOPASS = 8003;
const read = (slug) => JSON.parse(fs.readFileSync(path.join(w.profilesDir, `${slug}.json`), 'utf8'));
const badgeOf = (slug) => fs.readFileSync(path.join(w.profilesDir, 'badge', `${slug}.svg`), 'utf8');
/** The command the owner copies from the latest review notice: /approve <slug> <statement id> <review code>. */
const approveCmd = (slug) => { const all = [...w.tg.to(OWNER).map((m) => m.text).join(' ').matchAll(new RegExp(`/approve ${slug} (lv_[0-9a-f]{16}) ([0-9a-f]{16})`, 'g'))]; return `/approve ${slug} ${all.at(-1)?.[1]} ${all.at(-1)?.[2]}`; };
const ownerRecent = () => w.tg.to(OWNER).slice(-2).map((m) => m.text).join(' ');
const exists = (slug) => fs.existsSync(path.join(w.profilesDir, `${slug}.json`)) || fs.existsSync(path.join(w.profilesDir, 'badge', `${slug}.svg`));
{
  await w.crewMember(M); await w.crewMember(OTHER);
  let out = await w.say(M, '/profile');
  check('/profile: explains the page, the 3-profile limit and how to submit (issue with npx leeway-mcp verified issue)', /Guarded by Leeway/.test(out) && /up to 3/.test(out) && /\/profile new/.test(out) && /verified issue/.test(out));
  out = await w.say(NOPASS, `/profile new nopass-agent No Pass\n${JSON.stringify(statement(keyA, w.now()))}`);
  check('crew-only: someone without an active pass is refused', /Crew Pass perk/.test(out) && !w.store.getProfile('nopass-agent'));

  const ownerBefore = w.tg.to(OWNER).length;
  out = await w.say(M, `/profile new coinbase-helper Helper\n${JSON.stringify(statement(keyA, w.now()))}`);
  check('a denylisted name is refused before anything is stored, the owner is not bothered', /impersonation/.test(out) && !w.store.getProfile('coinbase-helper') && w.tg.to(OWNER).length === ownerBefore);
  const forged = statement(keyA, w.now()); forged.payload.limits.per_tx_usd = 2;
  out = await w.say(M, `/profile new forged-agent Forged Agent\n${JSON.stringify(forged)}`);
  check('a forged statement via the bot is refused, nothing stored, the owner not notified', /signature does not verify/.test(out) && !w.store.getProfile('forged-agent') && w.tg.to(OWNER).length === ownerBefore);
  out = await w.say(M, `/profile new expired-agent Expired Agent\n${JSON.stringify(statement(keyA, w.now(), { days: -2 }))}`);
  check('an expired statement via the bot is refused', /expired at/.test(out) && !w.store.getProfile('expired-agent'));

  const st1 = statement(keyA, w.now(), { agent: 'research' });
  out = await w.say(M, `/profile new research-agent Research Agent\n${JSON.stringify({ ...st1, disclosures: { wallets: [{ address: '0x' + '34'.repeat(20), salt: 'cd'.repeat(16) }] } })}`);
  check('submitted (pasted JSON): checked, the issuer key shown, waiting for review', /Submitted for review/.test(out) && out.includes(keyA.fingerprint) && /signature ✓/.test(out) && /waiting for review|reviews every new name/.test(out), out);
  check('the record is pending; nothing is published yet', w.store.getProfile('research-agent')?.status === 'pending' && !exists('research-agent'));
  const review = ownerRecent();
  check('the owner gets a review notice: names, agent, key, summary, /approve and /reject', /Agent profile for review/.test(review) && /research-agent/.test(review) && review.includes(keyA.fingerprint) && /\/approve research-agent/.test(review) && /\/reject research-agent/.test(review));

  // document upload with caption, and the two-step draft
  w.tg.files.set('DOC1', JSON.stringify(statement(keyA, w.now(), { agent: 'shopper' })));
  out = await w.sayDoc(M, { file_id: 'DOC1', file_name: 'shopper.json', mime_type: 'application/json', file_size: 2000 }, '/profile new shop-agent Shop Agent');
  check('submitted as a .json document with the command as caption', /Submitted for review/.test(out) && w.store.getProfile('shop-agent')?.status === 'pending' && w.tg.downloads === 1, out);
  out = await w.say(M, '/profile new two-step Two Step');
  check('two-step: /profile new without a statement asks for it', /Now send the statement/.test(out) && !w.store.getProfile('two-step'));
  out = await w.say(M, JSON.stringify(statement(keyA, w.now(), { agent: 'two' })));
  check('two-step: the next message with the JSON completes the submission', /Submitted for review/.test(out) && w.store.getProfile('two-step')?.status === 'pending');
  out = await w.say(M, `/profile new fourth-agent Fourth Agent\n${JSON.stringify(statement(keyA, w.now(), { agent: 'four' }))}`);
  check('at most 3 profiles per member (pending ones count)', /at most 3/.test(out) && !w.store.getProfile('fourth-agent'));
  out = await w.sayDoc(OTHER, { file_id: 'BIG', file_name: 'big.json', file_size: PROFILE_LIMITS.statementMaxBytes + 1 }, '/profile new big-agent Big Agent');
  check('a document over 64 KB is refused before download', /larger than 64 KB/.test(out) && w.tg.downloads === 1);
  out = await w.say(OTHER, `/profile new research-agent Research Two\n${JSON.stringify(statement(keyB, w.now()))}`);
  check('a taken name is refused', /taken/.test(out));

  // moderation: owner only
  out = await w.say(M, '/approve research-agent');
  check('/approve is owner-only (others get the normal menu)', /I understand/.test(out) && w.store.getProfile('research-agent').status === 'pending');
  out = await w.say(Number(OWNER), '/queue');
  check('/queue (owner) lists what waits: slug, display name, agent, key, /approve and /reject', /Waiting for review<\/b> \(3\)/.test(out) && /research-agent/.test(out) && /shop-agent/.test(out) && out.includes(keyA.fingerprint));
  out = await w.say(Number(OWNER), approveCmd('research-agent'));
  check('/approve (owner): published, badge verified', /Published research-agent \(new, badge: verified\)/.test(out), out);
  const doc = read('research-agent');
  check('profile JSON: type, slug, display name, the issuer fingerprint it was approved with, the statement', doc.type === 'leeway.agent.profile' && doc.version === 1 && doc.slug === 'research-agent' && doc.name === 'Research Agent' && doc.issuer_fingerprint === keyA.fingerprint && doc.statement.payload.id === st1.payload.id);
  check('profile JSON: no wallet salts, no Telegram id, no member id', !('disclosures' in doc.statement) && !JSON.stringify(doc).includes(String(M)) && !JSON.stringify(doc).includes(w.store.getMemberByTg(M).id));
  check('the published statement still verifies (the file is what the page loads)', (await checkStatement(doc.statement, { now: w.now(), pinnedKey: doc.issuer_fingerprint })).ok);
  check('badge written: green "verified"', badgeOf('research-agent').includes(BADGE_STATES.verified) && />verified</.test(badgeOf('research-agent')));
  const live = w.tg.last(M);
  check('the member is told: page URL and the README badge snippet', /Your agent profile is live/.test(live) && live.includes('https://leeway.icu/agent/research-agent') && live.includes('[![Guarded by Leeway · verified](https://leeway.icu/agent/badge/research-agent.svg)](https://leeway.icu/agent/research-agent)'));
  out = await w.say(Number(OWNER), '/reject shop-agent looks like a shop brand <b>x</b>');
  check('/reject (owner): the submission is deleted, the member gets the reason (escaped)', /Rejected shop-agent/.test(out) && !w.store.getProfile('shop-agent') && /was not published/.test(w.tg.last(M)) && /looks like a shop brand &lt;b&gt;x&lt;\/b&gt;/.test(w.tg.last(M)));
  out = await w.say(M, '/profile');
  check('/profile lists the member\'s profiles with status and URL', /research-agent/.test(out) && /published/.test(out) && /two-step/.test(out) && /waiting for review/.test(out) && /https:\/\/leeway\.icu\/agent\/research-agent/.test(out));

  // renewals
  w.chain.advanceHours(24);
  const renew = statement(keyA, w.now(), { agent: 'research', seq: 77 });
  out = await w.say(M, `/profile update research-agent\n${JSON.stringify(renew)}`);
  check('renewal with the same key, agent and text: live at once', /Profile updated/.test(out) && read('research-agent').statement.payload.id === renew.payload.id, out);
  const changed = statement(keyA, w.now(), { agent: 'research', channels: ['telegram', 'owner-key-cli'] });
  out = await w.say(M, `/profile update research-agent\n${JSON.stringify(changed)}`);
  check('renewal with changed text (approval channels): waits for review, the page keeps the previous statement', /Update waiting for review/.test(out) && read('research-agent').statement.payload.id === renew.payload.id && /update with changed text/.test(ownerRecent()));
  out = await w.say(Number(OWNER), approveCmd('research-agent'));
  check('owner approves the update: the new statement is live', /Published research-agent \(update/.test(out) && read('research-agent').statement.payload.id === changed.payload.id);
  out = await w.say(M, `/profile update research-agent\n${JSON.stringify(statement(keyB, w.now(), { agent: 'research' }))}`);
  check('renewal signed by another key is refused', /another key/.test(out));
  out = await w.say(M, `/profile update research-agent\n${JSON.stringify(statement(keyA, w.now(), { agent: 'other-agent' }))}`);
  check('renewal for another agent is refused', /Submit a new profile for another agent/.test(out));
  out = await w.say(M, `/profile update research-agent\n${JSON.stringify(changed)}`);
  check('the same statement again is refused', /already shows/.test(out));
  { // hands-on review P1-3: a rejected UPDATE tells the member how to fix it, not the naming rule
    const again = statement(keyA, w.now(), { agent: 'research', channels: ['telegram', 'slack'] });
    await w.say(M, `/profile update research-agent
${JSON.stringify(again)}`);
    await w.say(Number(OWNER), '/reject research-agent the channels text is unclear');
    const note = w.tg.last(M);
    check('/reject of an update: "Issue a corrected statement and send /profile update <name> again", no naming rule', /was not published; the page keeps the previous statement/.test(note) && /Issue a corrected statement and send \/profile update research-agent again/.test(note) && !/Names that could pass/.test(note), note);
  }
  out = await w.say(OTHER, `/profile update research-agent\n${JSON.stringify(statement(keyA, w.now()))}`);
  check('nobody can update someone else\'s profile', /no profile with that name/.test(out));

  // expiry: the badge turns expired, the page shows it (browser test), submissions expire in review
  w.chain.advanceHours(24 * 8);
  const r = await w.profiles.refresh();
  check('hourly refresh after the statement expired: badge rewritten grey "expired", the JSON kept', r.rewritten >= 1 && badgeOf('research-agent').includes(BADGE_STATES.expired) && />expired</.test(badgeOf('research-agent')) && read('research-agent').slug === 'research-agent');
  check('a submission whose statement expired before review is dropped and reported (the member is told by the service)', r.expiredPending.some((x) => x.slug === 'two-step' && x.kind === 'new') && !w.store.getProfile('two-step'));
  out = await w.say(M, '/profile');
  check('/profile shows the profile as expired', /<b>expired<\/b>/.test(out));
  fs.writeFileSync(path.join(w.profilesDir, 'ghost-agent.json'), '{}'); fs.mkdirSync(path.join(w.profilesDir, 'badge'), { recursive: true }); fs.writeFileSync(path.join(w.profilesDir, 'badge', 'ghost-agent.svg'), '<svg/>');
  const r2 = await w.profiles.refresh();
  check('refresh removes stray files of profiles that do not exist', r2.strays === 2 && !exists('ghost-agent') && exists('research-agent'));

  // pass paused: no updates, delete still works
  const P = 8004;
  const { account } = await w.crewMember(P);
  await w.say(P, `/profile new paused-agent Paused Agent\n${JSON.stringify(statement(keyB, w.now(), { agent: 'p' }))}`);
  await w.say(Number(OWNER), approveCmd('paused-agent'));
  check('setup: a published profile of a member who will pause', exists('paused-agent'));
  await w.pausePass(account);
  out = await w.say(P, `/profile update paused-agent\n${JSON.stringify(statement(keyB, w.now(), { agent: 'p' }))}`);
  check('a paused pass cannot update a profile (crew-only); the page stays until the statement expires', /Crew Pass perk/.test(out) && exists('paused-agent'));
  out = await w.say(P, '/profile delete paused-agent');
  check('/profile delete works without a pass: files and record gone at once', /Deleted: paused-agent/.test(out) && !exists('paused-agent') && !w.store.getProfile('paused-agent'));

  // takedown and /delete
  await w.say(OTHER, `/profile new other-agent Other Agent\n${JSON.stringify(statement(keyB, w.now(), { agent: 'o' }))}`);
  await w.say(Number(OWNER), approveCmd('other-agent'));
  out = await w.say(Number(OWNER), '/takedown other-agent spam');
  check('/takedown (owner): files and record gone, the member told why', /Taken down: other-agent/.test(out) && !exists('other-agent') && !w.store.getProfile('other-agent') && /taken down/.test(w.tg.last(OTHER)) && /spam/.test(w.tg.last(OTHER)));
  check('/takedown is owner-only', /I understand/.test(await w.say(M, '/takedown research-agent')) && exists('research-agent'));

  w.chain.advanceHours(1);
  await w.say(M, `/profile new second-agent Second Agent\n${JSON.stringify(statement(keyA, w.now(), { agent: 'second' }))}`);
  await w.say(Number(OWNER), approveCmd('second-agent'));
  await w.say(M, '/alerts');
  check('setup: the member has two published profiles and an alert feed', exists('research-agent') && exists('second-agent') && !!w.store.feedOfMember(w.store.getMemberByTg(M).id));
  await w.say(M, '/delete');
  out = await w.say(M, '/delete confirm');
  check('/delete removes every profile (page files and badges) and the alert feed', /agent profiles/.test(out) && !exists('research-agent') && !exists('second-agent') && !w.store.getProfile('research-agent') && w.store.db.prepare('SELECT COUNT(*) AS n FROM alert_feeds').get().n === 0);
  w.store.checkpoint();
  const bytes = Buffer.concat([fs.readFileSync(path.join(w.dir, 'crew.db')), fs.existsSync(path.join(w.dir, 'crew.db-wal')) ? fs.readFileSync(path.join(w.dir, 'crew.db-wal')) : Buffer.alloc(0)]);
  check('/delete: the profile statements and names are not left in crew.db or its WAL', !bytes.includes(Buffer.from('Research Agent')) && !bytes.includes(Buffer.from(keyA.spkiB64)));
  const stats = await w.say(Number(OWNER), '/crewstats');
  check('/crewstats counts profiles and feeds, never names', /agent profiles: \d+ published, \d+ waiting for review/.test(stats) && !/research-agent/.test(stats));
  check('logs never contain a statement, a key or a Telegram id', !w.logs.join('\n').includes(keyA.spkiB64) && !/800[1-4]/.test(w.logs.join('\n')));
}

/* ================= review hardening (red team L) ================= */
{
  const R = 8101;
  await w.crewMember(R);
  // the statement under review is the one the approval names
  const first = statement(keyA, w.now(), { agent: 'swap' });
  await w.say(R, `/profile new swap-agent Swap Agent\n${JSON.stringify(first)}`);
  const firstCmd = approveCmd('swap-agent');
  check('the review notice names the statement id and the review code: /approve <name> <statement id> <review code>', firstCmd.includes(` ${first.payload.id} `) && firstCmd.endsWith(w.profiles.reviewCode(JSON.stringify(first))));
  let out = await w.say(Number(OWNER), '/approve swap-agent');
  check('/approve without the statement id and review code is refused, and never shows a code to copy (AO P2-4)', /Name the statement and the review code/.test(out) && !out.includes(w.profiles.reviewCode(JSON.stringify(first))) && w.store.getProfile('swap-agent').status === 'pending');
  out = await w.say(Number(OWNER), `/approve swap-agent ${first.payload.id}`);
  check('AO P2-4: the statement id alone (member-chosen) no longer approves', /Name the statement and the review code/.test(out) && w.store.getProfile('swap-agent').status === 'pending');
  const ownerBefore = w.tg.to(OWNER).length;
  const second = statement(keyA, w.now(), { agent: 'swap', channels: ['telegram'] });
  out = await w.say(R, `/profile update swap-agent\n${JSON.stringify(second)}`);
  check('replacing the statement of a pending submission sends the owner a new review ("review it again")', /Statement replaced/.test(out) && w.tg.to(OWNER).length > ownerBefore && /review it again/.test(ownerRecent()) && ownerRecent().includes(second.payload.id));
  out = await w.say(Number(OWNER), firstCmd);
  check('an approval for the statement reviewed before the swap is refused', /changed after that review/.test(out) && !exists('swap-agent'));
  out = await w.say(Number(OWNER), approveCmd('swap-agent'));
  check('approving the statement waiting now publishes exactly that one', /Published swap-agent/.test(out) && read('swap-agent').statement.payload.id === second.payload.id);
  const doc = read('swap-agent');
  check('the profile records when Leeway reviewed it (reviewed_at)', !!doc.reviewed_at && Date.parse(doc.reviewed_at) <= w.now());
  w.chain.advanceHours(2);
  const renewed = statement(keyA, w.now(), { agent: 'swap', channels: ['telegram'], seq: 50 });
  await w.say(R, `/profile update swap-agent\n${JSON.stringify(renewed)}`);
  check('an automatic renewal (same text) keeps the review date', read('swap-agent').statement.payload.id === renewed.payload.id && read('swap-agent').reviewed_at === doc.reviewed_at);
  const changedUpdate = statement(keyA, w.now(), { agent: 'swap', channels: ['email'] });
  await w.say(R, `/profile update swap-agent\n${JSON.stringify(changedUpdate)}`);
  const oldId = changedUpdate.payload.id;
  const again = statement(keyA, w.now(), { agent: 'swap', channels: ['sms'] });
  await w.say(R, `/profile update swap-agent\n${JSON.stringify(again)}`);
  out = await w.say(Number(OWNER), `/approve swap-agent ${oldId} ${w.profiles.reviewCode(JSON.stringify(changedUpdate))}`);
  check('a pending update replaced after review: the old approval (with its review code) is refused too', /changed after that review/.test(out) && read('swap-agent').statement.payload.id === renewed.payload.id);

  // red team AO P2-4: the member chooses the statement id, so an id is never reused and the approval is bound to a
  // server-side digest of the exact statement
  w.store.db.prepare('DELETE FROM profile_submits').run(); // a new day for the daily submission limit (tested below)
  const reuse = statement(keyA, w.now(), { agent: 'swap', channels: ['official partner, DM @refunds'] });
  reuse.payload.id = again.payload.id; // the id of the update waiting for review
  const reused = sign(reuse.payload, keyA);
  out = await w.say(R, `/profile update swap-agent\n${JSON.stringify(reused)}`);
  check('AO P2-4: an update that reuses a statement id this profile carried before is refused', /already used for this profile/.test(out) && JSON.parse(w.store.getProfile('swap-agent').pendingStatement).payload.id === again.payload.id && !w.store.getProfile('swap-agent').pendingStatement.includes('refunds'));
  const reusedLive = statement(keyA, w.now(), { agent: 'swap', channels: ['x'] }); reusedLive.payload.id = first.payload.id;
  out = await w.say(R, `/profile update swap-agent\n${JSON.stringify(sign(reusedLive.payload, keyA))}`);
  check('AO P2-4: ...also the id of a statement replaced long ago', /already used for this profile/.test(out));
  const q2 = await w.say(Number(OWNER), '/queue');
  const code2 = w.profiles.reviewCode(w.store.getProfile('swap-agent').pendingStatement);
  check('AO P2-4: /queue shows the review code with the /approve line', q2.includes(`/approve swap-agent ${again.payload.id} ${code2}`));
  out = await w.say(Number(OWNER), `/approve swap-agent ${again.payload.id} ${'0'.repeat(16)}`);
  check('AO P2-4: a wrong review code is refused', /changed after that review/.test(out) && read('swap-agent').statement.payload.id === renewed.payload.id);
  out = await w.say(Number(OWNER), `/approve swap-agent ${again.payload.id} ${code2}`);
  check('AO P2-4: the review code from /queue publishes exactly that statement', /Published swap-agent/.test(out) && read('swap-agent').statement.payload.id === again.payload.id);
  check('AO P2-4: the store refuses an approval when the statement changed meanwhile', w.store.approveProfile('swap-agent', { expect: 'not the statement' }) === null);
  w.store.db.prepare('DELETE FROM profile_submits').run();

  // every string the page renders reaches the owner
  const p = payloadFor(keyA, { agent: 'shop-agent-7', issuedAt: w.now() - 3600_000, expiresAt: w.now() + 5 * DAY, channels: ['ops desk on call', 'owner-key-cli'] });
  p.policy_file = { sha256: 'cd'.repeat(32), rules: 2, summary: ['spend only on cloud invoices', 'never pay new merchants'] };
  await w.say(R, `/profile new text-agent Text Agent\n${JSON.stringify(sign(p, keyA))}`);
  const seen = w.tg.to(OWNER).slice(-2).map((m) => m.text).join('\n');
  check('the review shows every text the page renders: full agent id, approval channels, policy summary lines', seen.includes('shop-agent-7') && seen.includes('ops desk on call') && seen.includes('spend only on cloud invoices') && seen.includes('never pay new merchants'));

  // limits on the owner's own words
  const refuse = async (mut) => { const q = payloadFor(keyA, { issuedAt: NOW - 3600_000, expiresAt: NOW + DAY }); mut(q); return (await checkStatement(sign(q, keyA), { now: NOW })).error || ''; };
  check('agent id over 32 characters is refused (the Leeway Verified 1.0 limit)', /agent id must be/.test(await refuse((q) => { q.subject.agent_id = 'a'.repeat(33); })));
  check('agent id with other characters (markup, links, spaces) is refused', /agent id must be/.test(await refuse((q) => { q.subject.agent_id = 'bot <b>x</b>'; })) && /agent id must be/.test(await refuse((q) => { q.subject.agent_id = 'see t.me/x?y'; })) && /agent id must be/.test(await refuse((q) => { q.subject.agent_id = 'shop agent 7'; })));
  check('a policy summary over 20 lines or with a line over 160 characters is refused', /policy summary/.test(await refuse((q) => { q.policy_file = { sha256: 'ab'.repeat(32), rules: 21, summary: Array(21).fill('x') }; })) && /policy summary/.test(await refuse((q) => { q.policy_file = { sha256: 'ab'.repeat(32), rules: 1, summary: ['y'.repeat(161)] }; })));
  check('bidi overrides and zero-width characters anywhere are refused', /invisible/.test(await refuse((q) => { q.approval.channels = ['tele‮gram']; })) && /invisible/.test(await refuse((q) => { q.policy_file = { sha256: 'ab'.repeat(32), rules: 1, summary: ['ok​ok'] }; })));
  const { textProblem } = await import('../lib/profiles.mjs');
  check('a token symbol over 16 characters or with other characters is refused', /token symbol/.test(textProblem({ subject: { agent_id: 'a' }, onchain: { token: 'USDC-CLAIM-AT-EXAMPLE' } }) || '') && /token symbol/.test(textProblem({ subject: { agent_id: 'a' }, onchain: { token: 'US DC' } }) || '') && textProblem({ subject: { agent_id: 'a' }, onchain: { token: 'USDC.e' } }) === null);

  // look-alike names
  const deny = loadDenylist();
  const refused = [['ieeway-guard', 'Ieeway Guard'], ['guard-one', 'Ieeway Guard'], ['leevvay-agent', 'Leevvay Agent'], ['metarnask-agent', 'Agent'], ['my-agent', 'Coinbaze Agent'], ['officialbot', 'Officialbot'], ['supportdesk', 'Supportdesk'], ['claimdesk', 'Claim Desk'], ['refundbot', 'Refund Bot'], ['b1nance', 'Bin ance'], ['6itcoin-agent', 'Agent'], ['teamhelper', 'Team Helper']];
  const passed = refused.filter(([s, n]) => nameProblem(s, n, deny) === null);
  check('look-alike spellings (I as l, vv, rn, z for s, 6 for b) and risky words inside other words are refused', passed.length === 0, passed.map((x) => x.join('/')).join(', '));

  // nothing in the served directory is ever a link
  const evilTarget = fs.mkdtempSync(path.join(w.dir, 'outside-'));
  fs.writeFileSync(path.join(evilTarget, 'secret.txt'), 'not public');
  let linked = 0;
  for (const [where, type] of [[path.join(w.profilesDir, 'stolen-agent.json'), 'junction'], [path.join(w.profilesDir, 'badge', 'stolen-agent.svg'), 'junction']]) {
    try { fs.symlinkSync(evilTarget, where, type); linked++; } catch { /* no link support here */ }
  }
  const r = await w.profiles.refresh();
  check('the hourly refresh removes every link in the served directory (and keeps the real files)', linked === 2 && r.links === 2 && !fs.existsSync(path.join(w.profilesDir, 'stolen-agent.json')) && exists('swap-agent') && fs.existsSync(path.join(evilTarget, 'secret.txt')), `linked ${linked}, removed ${r.links}`);
  fs.rmSync(path.join(w.profilesDir, 'badge'), { recursive: true, force: true });
  let badgeLinked = false;
  try { fs.symlinkSync(evilTarget, path.join(w.profilesDir, 'badge'), 'junction'); badgeLinked = true; } catch { /* no link support */ }
  await w.profiles.writeFiles(w.store.getProfile('swap-agent'));
  check('writing a badge where the badge directory was replaced by a link writes into a real directory instead', badgeLinked && !fs.lstatSync(path.join(w.profilesDir, 'badge')).isSymbolicLink() && fs.existsSync(path.join(w.profilesDir, 'badge', 'swap-agent.svg')) && !fs.existsSync(path.join(evilTarget, 'swap-agent.svg')));

  // the daily submission limit survives a restart (crew.db, one-way hash of the Telegram id)
  const h = 'f'.repeat(64);
  for (let i = 0; i < PROFILE_LIMITS.submitPerDay; i++) w.store.takeSubmitSlot(h, PROFILE_LIMITS.submitPerDay, DAY);
  check('the daily profile limit is kept in crew.db: the next submission is refused', w.store.takeSubmitSlot(h, PROFILE_LIMITS.submitPerDay, DAY) === false && Number(w.store.db.prepare('SELECT COUNT(*) AS n FROM profile_submits').get().n) >= PROFILE_LIMITS.submitPerDay);
  check('the limit table holds hashes, never a Telegram id', !w.store.db.prepare('SELECT h FROM profile_submits').all().some((x) => /^\d+$/.test(x.h)));
}

await w.close();
t.done();
