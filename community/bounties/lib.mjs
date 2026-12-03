// Leeway bounties: shared, deterministic helpers.
// The registry (bounties.json, committed) says WHICH GitHub issues are bounties and HOW MUCH each pays.
// Amounts are never read from GitHub issue text or from a payout file. The private state (data/state.json,
// gitignored) holds what sync learned from GitHub and the owner's award decisions (winner GitHub id + wallet).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAddress } from 'viem';
import { GENESIS, canonical, sha256, stableJson, toUnits, lc, isAddr, withManifest, writeFileAtomic } from '../rewards/lib.mjs';
import { appendEvent, readJson, writeJsonAtomic } from '../contest/lib.mjs';

export const BHERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_REGISTRY = path.join(BHERE, 'bounties.json');
export const DEFAULT_BDATA = path.join(BHERE, 'data');
export const DEFAULT_BSITE = path.join(BHERE, '..', '..', 'site', 'bounties');
export const DEFAULT_QUESTS_DATA = path.join(BHERE, '..', 'quests', 'data');
export const DEFAULT_PAY_JOURNALS = path.join(BHERE, '..', 'rewards', 'payouts');
export const EXPECTED = Object.freeze({ token: '0x5be29ba60b02e87e50c50b7a75b28cba204ab986', chainId: 4663, decimals: 18 });
/** Public states. "closed" = cancelled or closed without a winner. */
export const STATUSES = Object.freeze(['open', 'claimed', 'in-review', 'paid', 'closed']);
export const BOUNTY_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

const stripMeta = (o) => Object.fromEntries(Object.entries(o).filter(([k]) => !k.startsWith('_')));

/* ---------- registry ---------- */

export function loadRegistry(file = DEFAULT_REGISTRY) {
  return normalizeRegistry(JSON.parse(fs.readFileSync(file, 'utf8')), path.dirname(path.resolve(file)));
}

export function normalizeRegistry(raw, baseDir = BHERE) {
  const r = stripMeta(raw);
  for (const k of ['repo', 'label', 'token', 'chainId', 'decimals', 'maxBountyTokens', 'bounties']) if (r[k] === undefined) throw new Error(`bounties registry: missing "${k}"`);
  if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(String(r.repo))) throw new Error('bounties registry: repo must be "owner/name"');
  if (!/^[A-Za-z0-9 ._:-]{1,50}$/.test(String(r.label))) throw new Error('bounties registry: bad label');
  if (lc(r.token) !== EXPECTED.token || r.chainId !== EXPECTED.chainId || r.decimals !== EXPECTED.decimals) throw new Error('bounties registry: token/chainId/decimals must be $LEEWAY on Robinhood Chain (4663, 18)');
  const cap = toUnits(r.maxBountyTokens, r.decimals);
  if (!Array.isArray(r.bounties)) throw new Error('bounties registry: bounties must be an array');
  const ids = new Set(); const issues = new Set();
  const bounties = r.bounties.map((b0) => {
    const b = stripMeta(b0);
    if (!BOUNTY_ID.test(String(b.id))) throw new Error(`bounties registry: id "${b.id}" must match ${BOUNTY_ID}`);
    if (ids.has(b.id)) throw new Error(`bounties registry: duplicate id ${b.id}`);
    if (!(Number.isInteger(b.issue) && b.issue > 0)) throw new Error(`bounties registry: ${b.id} issue must be a positive integer`);
    if (issues.has(b.issue)) throw new Error(`bounties registry: issue #${b.issue} is listed twice`);
    ids.add(b.id); issues.add(b.issue);
    const wei = toUnits(b.tokens, r.decimals);
    if (wei <= 0n) throw new Error(`bounties registry: ${b.id} amount must be positive`);
    if (wei > cap) throw new Error(`bounties registry: ${b.id} amount ${b.tokens} exceeds maxBountyTokens ${r.maxBountyTokens}`);
    return { id: b.id, issue: b.issue, tokens: String(b.tokens), wei, cancelled: b.cancelled === true, placeholder: /PLACEHOLDER/.test(String(b0._status || '')) };
  });
  return {
    repo: r.repo, label: r.label, token: getAddress(lc(r.token)), chainId: r.chainId, decimals: r.decimals,
    maxBountyTokens: String(r.maxBountyTokens), rpc: r.rpc || 'https://rpc.mainnet.chain.robinhood.com',
    exclusionsFile: r.exclusionsFile ? path.resolve(baseDir, r.exclusionsFile) : null,
    excludedAddresses: (r.excludedAddresses || []).map(lc), bounties, baseDir,
  };
}
export const findBounty = (reg, id) => reg.bounties.find((b) => b.id === String(id)) || null;
export const issueUrl = (reg, n) => `https://github.com/${reg.repo}/issues/${n}`;

/* ---------- private store ---------- */

export function openBountyStore(dataDir = DEFAULT_BDATA) {
  const f = { state: path.join(dataDir, 'state.json'), events: path.join(dataDir, 'events.jsonl'), payouts: path.join(dataDir, 'payouts') };
  return {
    files: f,
    state: () => readJson(f.state, { syncedAt: null, bounties: {} }),
    save: (s) => writeJsonAtomic(f.state, s),
    event: (e) => appendEvent(f.events, e),
  };
}
/** Award records by bounty id (the input pay.mjs checks recipients against). */
export const awardsOf = (state) => Object.fromEntries(Object.entries(state.bounties || {}).filter(([, b]) => b.award).map(([id, b]) => [id, { ...b.award, paid: b.paid || null }]));

/** Quests bot users (Telegram id -> { wallet, github }) from quests/data/participants.json. Private. */
export const loadQuestsUsers = (questsDataDir = DEFAULT_QUESTS_DATA) => readJson(path.join(questsDataDir, 'participants.json'), { users: {} }).users;

/**
 * The quests user who proved this GitHub account (bio/gist code) AND proved a wallet with a signature.
 * Returns { ok:true, user, wallet } or { ok:false, reason }.
 */
export function linkedWinner(users, { login = null, githubId = null }) {
  const u = Object.values(users || {}).find((x) => x.github && (githubId !== null ? x.github.id === githubId : lc(x.github.login) === lc(login)));
  if (!u) return { ok: false, reason: 'no-github' };
  if (!Number.isInteger(u.github.id)) return { ok: false, reason: 'no-github' };
  if (!u.wallet || !isAddr(u.wallet.address)) return { ok: false, reason: 'no-wallet' };
  if (u.wallet.proof !== 'signature') return { ok: false, reason: 'no-signature' };
  return { ok: true, user: u, wallet: getAddress(lc(u.wallet.address)) };
}

/* ---------- GitHub → status ---------- */

const REF = (n) => new RegExp(`(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\\s*:?\\s*#${n}(?!\\d)`, 'i');
/** Status of one registry bounty from its issue, the open PRs and the private award/paid record. */
export function deriveStatus(b, issue, openPrs, rec, label) {
  if (rec?.paid) return 'paid';
  if (!issue || issue.pull_request) return 'unlisted';
  const hasLabel = (issue.labels || []).some((l) => lc(typeof l === 'string' ? l : l?.name) === lc(label));
  if (!hasLabel) return 'unlisted';
  if (rec?.award) return 'in-review'; // winner chosen, payment pending
  if (b.cancelled || issue.state === 'closed') return 'closed';
  const inReviewLabel = (issue.labels || []).some((l) => lc(typeof l === 'string' ? l : l?.name) === 'in-review');
  if (inReviewLabel || openPrs.some((p) => REF(b.issue).test(`${p.title || ''}\n${p.body || ''}`))) return 'in-review';
  if ((issue.assignees && issue.assignees.length) || issue.assignee) return 'claimed';
  return 'open';
}

/** Read-only sync from the public GitHub API. Never writes to GitHub. */
export async function syncFromGithub({ reg, gh, store, now = Date.now }) {
  const issues = await gh.issuesWithLabel(reg.repo, reg.label, '1970-01-01T00:00:00Z');
  const byNum = new Map(issues.filter((i) => !i.pull_request).map((i) => [i.number, i]));
  // An issue in the registry may have lost the label: fetch it directly so we can say so.
  for (const b of reg.bounties) if (!byNum.has(b.issue)) { const i = await gh.issue(reg.repo, b.issue); if (i) byNum.set(b.issue, i); }
  const prs = await gh.openPulls(reg.repo);
  const st = store.state();
  const at = new Date(now()).toISOString();
  const seen = new Set();
  for (const b of reg.bounties) {
    const i = byNum.get(b.issue);
    const rec = (st.bounties[b.id] ||= {});
    rec.issue = b.issue;
    rec.title = i ? String(i.title || '').slice(0, 200) : null;
    rec.issueState = i ? i.state : 'missing';
    rec.claimedBy = i && i.assignee?.login ? String(i.assignee.login) : null;
    rec.status = deriveStatus(b, i, prs, rec, reg.label);
    rec.syncedAt = at;
    seen.add(b.issue);
  }
  st.syncedAt = at;
  // Labelled issues that are NOT in the registry have no amount: reported, never listed.
  st.unregistered = [...byNum.values()].filter((i) => !seen.has(i.number) && (i.labels || []).some((l) => lc(l?.name ?? l) === lc(reg.label))).map((i) => i.number).sort((a, b) => a - b);
  store.save(st);
  return st;
}

/* ---------- pay journals → paid ---------- */

/** Confirmed bounty payments from rewards/payouts/bounty-*.jsonl: Map(bountyId -> { txHash, block, address, at }). */
export function paidFromJournals(journalDir = DEFAULT_PAY_JOURNALS) {
  const out = new Map();
  if (!fs.existsSync(journalDir)) return out;
  for (const f of fs.readdirSync(journalDir).filter((x) => /^bounty-.+\.jsonl$/.test(x)).sort()) {
    for (const line of fs.readFileSync(path.join(journalDir, f), 'utf8').split('\n').filter(Boolean)) {
      let e; try { e = JSON.parse(line); } catch { throw new Error(`corrupt pay journal line in ${f}`); }
      if (e.status === 'confirmed' && e.bounty) out.set(e.bounty, { txHash: e.txHash, block: e.block ?? null, address: e.address, at: e.at });
    }
  }
  return out;
}
/** Mark bounties paid from the journals. Returns the ids newly marked. */
export function reconcilePaid(store, journalDir = DEFAULT_PAY_JOURNALS, now = Date.now) {
  const paid = paidFromJournals(journalDir);
  const st = store.state(); const marked = [];
  for (const [id, p] of paid) {
    const rec = st.bounties[id];
    if (!rec || rec.paid) continue;
    if (rec.award && lc(rec.award.wallet) !== lc(p.address)) throw new Error(`journal says bounty ${id} was paid to ${p.address}, but the award wallet is ${rec.award.wallet}; resolve by hand`);
    rec.paid = { txHash: p.txHash, block: p.block, at: p.at };
    rec.status = 'paid';
    marked.push(id);
    store.event({ at: new Date(now()).toISOString(), type: 'bounty-paid', bounty: id, txHash: p.txHash });
  }
  if (marked.length) store.save(st);
  return marked;
}

/* ---------- payout file (kind "bounty") ---------- */

/**
 * Shared payout schema, kind "bounty". One recipient per bounty, amount = registry amount.
 * recipients[i].bounty and meta.bounties[i] name the bounty; meta.awardedBlock is where pay.mjs starts its
 * on-chain double-pay scan (the earliest award block of the batch).
 */
export function buildBountyPayout(reg, state, ids) {
  const uniq = [...new Set(ids.map(String))].sort();
  if (!uniq.length) throw new Error('no bounty ids given');
  const rows = uniq.map((id) => {
    const b = findBounty(reg, id);
    if (!b) throw new Error(`bounty ${id} is not in the registry`);
    if (b.cancelled) throw new Error(`bounty ${id} is cancelled in the registry`);
    if (b.placeholder) throw new Error(`bounty ${id} is still a PLACEHOLDER example in the registry: set the real amount and remove "_status"`);
    const rec = state.bounties[id];
    if (!rec?.award) throw new Error(`bounty ${id} has no winner yet (run: bounties.mjs award ${id} --github <login> --pr <n>)`);
    if (rec.paid) throw new Error(`bounty ${id} is already paid (${rec.paid.txHash})`);
    return { b, a: rec.award };
  });
  const wallets = rows.map((r) => lc(r.a.wallet));
  if (new Set(wallets).size !== wallets.length) throw new Error('the same wallet wins two bounties in this batch: make one payout file per bounty');
  const recipients = rows.map(({ b, a }) => ({ address: getAddress(lc(a.wallet)), amount: b.wei.toString(), bounty: b.id }));
  const total = recipients.reduce((s, r) => s + BigInt(r.amount), 0n);
  const id = uniq.length === 1 ? uniq[0] : `batch-${sha256(canonical(uniq)).slice(0, 12)}`;
  return withManifest({
    kind: 'bounty', id, token: reg.token, chainId: reg.chainId, decimals: reg.decimals, total: total.toString(), recipients,
    meta: {
      repo: reg.repo,
      bounties: rows.map(({ b, a }) => ({ id: b.id, issue: b.issue, tokens: b.tokens, githubId: a.githubId, pr: a.pr ?? null, awardedAt: a.awardedAt })),
      awardedBlock: Math.min(...rows.map(({ a }) => a.awardedBlock)),
    },
    prevManifest: GENESIS,
  });
}

/**
 * Offline checks pay.mjs runs on a kind "bounty" file. Amounts come from the registry, the recipient must be the
 * wallet the owner awarded AND the wallet the winning GitHub account's Telegram user proved with a signature
 * (quests bot data), and a bounty that is already paid is refused. Returns a list of errors (empty = ok).
 */
export function checkBountyPayout(doc, { registry, awards, users }) {
  const errs = [];
  if (!registry) return ['bounties registry not available (pass --bounties-config)'];
  if (lc(registry.token) !== EXPECTED.token || registry.chainId !== EXPECTED.chainId || registry.decimals !== EXPECTED.decimals) errs.push('bounties registry token/chainId/decimals do not match $LEEWAY');
  const metaB = doc.meta?.bounties;
  if (!Array.isArray(metaB) || metaB.length !== doc.recipients.length) return [...errs, 'meta.bounties must list one bounty per recipient'];
  if (!Number.isInteger(doc.meta?.awardedBlock)) errs.push('bounty file has no integer meta.awardedBlock');
  const seen = new Set(); let want = 0n; let minBlock = Infinity;
  doc.recipients.forEach((r, i) => {
    const m = metaB[i] || {};
    const id = String(m.id);
    if (r.bounty !== m.id) errs.push(`recipient ${i}: bounty "${r.bounty}" != meta.bounties[${i}].id "${m.id}"`);
    if (seen.has(id)) { errs.push(`bounty ${id} is listed twice`); return; }
    seen.add(id);
    const b = findBounty(registry, id);
    if (!b) { errs.push(`bounty ${id} is not in the registry`); return; }
    if (b.cancelled) errs.push(`bounty ${id} is cancelled in the registry`);
    if (b.placeholder) errs.push(`bounty ${id} is still a PLACEHOLDER example in the registry`);
    if (m.issue !== b.issue) errs.push(`bounty ${id}: issue #${m.issue} != registry issue #${b.issue}`);
    want += b.wei;
    if (String(r.amount) !== b.wei.toString()) errs.push(`bounty ${id}: amount ${r.amount} wei != registry amount ${b.tokens} LEEWAY (${b.wei} wei)`);
    const a = awards?.[id];
    if (!a) { errs.push(`bounty ${id} has no award (winner) recorded`); return; }
    if (a.paid) errs.push(`bounty ${id} is already paid (${a.paid.txHash})`);
    minBlock = Math.min(minBlock, a.awardedBlock);
    if (m.githubId !== a.githubId) errs.push(`bounty ${id}: meta githubId ${m.githubId} != awarded GitHub account ${a.githubId}`);
    if (lc(r.address) !== lc(a.wallet)) errs.push(`bounty ${id}: recipient ${r.address} is not the awarded wallet`);
    const w = linkedWinner(users, { githubId: a.githubId });
    if (!w.ok) errs.push(`bounty ${id}: the winning GitHub account has no signature-proven wallet in the bot (${w.reason})`);
    else if (lc(w.wallet) !== lc(r.address)) errs.push(`bounty ${id}: recipient ${r.address} is not the wallet linked to the winning GitHub account`);
  });
  if (doc.recipients.length && BigInt(doc.total) !== want) errs.push(`total ${doc.total} != sum of registry amounts ${want}`);
  if (Number.isInteger(doc.meta?.awardedBlock) && Number.isFinite(minBlock) && doc.meta.awardedBlock > minBlock) errs.push(`meta.awardedBlock ${doc.meta.awardedBlock} is after the earliest award block ${minBlock}`);
  return errs;
}

/* ---------- public site export ---------- */

export const shortAddr = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;
/**
 * site/bounties/latest.json. Public fields only: issue number, title, amount, status, short winner wallet,
 * the payment tx (public on chain anyway) and the GitHub login only when the winner chose "public" in the bot.
 * Never Telegram ids, never full wallets of unpaid winners, never unlisted bounties.
 */
export function siteExport(reg, state, users, generatedAt, { allowPlaceholders = false } = {}) {
  const out = [];
  for (const b of reg.bounties) {
    if (b.placeholder && !allowPlaceholders) continue; // examples are never published as real bounties
    const rec = state.bounties[b.id];
    if (!rec || !STATUSES.includes(rec.status)) continue;
    let winner = null;
    if (rec.award) {
      const u = Object.values(users || {}).find((x) => x.github && x.github.id === rec.award.githubId);
      winner = { wallet: shortAddr(getAddress(lc(rec.award.wallet))), ...(u?.github?.public === true && { github: u.github.login }) };
    }
    out.push({
      id: b.id, issue: b.issue, url: issueUrl(reg, b.issue), title: rec.title || `Issue #${b.issue}`, tokens: b.tokens, status: rec.status,
      winner, paidTx: rec.paid?.txHash ?? null,
    });
  }
  const sum = (st) => out.filter((x) => st.includes(x.status)).reduce((s, x) => s + BigInt(x.tokens), 0n).toString();
  return {
    generatedAt, repo: reg.repo, label: reg.label, token: reg.token, chainId: reg.chainId,
    counts: Object.fromEntries(STATUSES.map((s) => [s, out.filter((x) => x.status === s).length])),
    openTokens: sum(['open', 'claimed', 'in-review']), paidTokens: sum(['paid']),
    bounties: out,
  };
}
export function writeSite(siteDir, slim) {
  writeFileAtomic(path.join(siteDir, 'latest.json'), stableJson(slim));
  return path.join(siteDir, 'latest.json');
}
