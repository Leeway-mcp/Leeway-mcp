// Team log: the shapes every team signature is made over, the roster hash, and an offline reader of the ledger's team
// entries (`leeway-mcp team log`, `leeway-mcp team log verify <ledger.jsonl>`).
//
// This module imports nothing of Leeway's configuration, so a ledger export can be checked on any machine with the file
// alone: the hash chain, who voted on what, and every key-signed vote's Ed25519 signature against the public key the
// roster recorded in the ledger at the time (roster_changed entries carry the approvers' public keys). Telegram votes
// are the server's HMAC attestations (keyed by the bot token) and cannot be checked offline: they are listed as such.
//
// Ledger entries read here (written by policy.js, approvals.js and team.js):
//   roster_changed   {version, hash, prevRoster, quorum, approvers: [{id, name, publicKey, telegram?, roles, disabled}],
//                     change: {op, ...}, approval?: <request id>, proof?: {via: 'owner', sig}, by}
//   approval_quorum  {approval, paramsHash, need, useBy, agentId?}            a team request and what it needs
//   approval_vote    {subject, target, bound (the hash the vote covers), useBy?, approver, decision, via, sigHash, sig?, agentId?}
//                    (0.9 entries have no `bound`, `useBy` or `sig`: the approval_quorum entry gives an approval's hash)
//   approval_decided {approval, decision, by, useBy?, agentId?}
//   approver_disabled {approver, by}
//   vote_refused     {approval | target, approver?, reason, by}                a vote that was refused and why
import crypto from 'node:crypto';

/** The exit code `team log` returns: 0 verified, 1 a check failed, 2 consistent but the genesis owner signature was not checked. */
export const exitCodeOf = (log) => (!log.ok ? 1 : log.anchor === 'unverified' ? 2 : 0);

/** Canonical JSON (sorted keys, no whitespace): what is signed and hashed. */
export const canonical = (v) => (v && typeof v === 'object' && !Array.isArray(v)
  ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`
  : JSON.stringify(v ?? null));
export const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
/** The ledger's entry hash: SHA-256 of the canonical entry without its `hash` field (policy.js hashOf). */
export const entryHash = ({ hash, ...rest }) => crypto.createHash('sha256').update(canonicalEntry(rest)).digest('hex');
// policy.js canonicalises `undefined` as JSON.stringify does (the key is dropped); entries never carry undefined
const canonicalEntry = (v) => (v && typeof v === 'object' && !Array.isArray(v)
  ? `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonicalEntry(v[k])}`).join(',')}}`
  : JSON.stringify(v));
export const GENESIS = '0'.repeat(64);

/** What an approver signs for one decision (team.js castVote): the same object for every subject. */
export function votePayload({ subject, id, hash, useBy, decision, approver, via, tg = null }) {
  return { t: 'leeway-team-vote', v: 1, subject: String(subject), id: String(id), hash: String(hash), useBy: useBy == null ? null : String(useBy), decision: decision === 'approve' ? 'approve' : 'deny', approver: String(approver), via: String(via), ...(tg != null && { tg: String(tg) }) };
}
/** The ledger's short hash of a signature (never the Telegram attestation itself). */
export const sigHash = (sig) => sha256(String(sig)).slice(0, 16);

/** The roster fields the hash covers: identity, key, Telegram id, roles and status; never timestamps or 0.9 proofs. */
export const rosterEntryView = (a) => ({ id: String(a.id), name: a.name == null ? String(a.id) : String(a.name), publicKey: String(a.publicKey), telegram: a.telegram == null ? null : String(a.telegram), roles: [...(a.roles ?? [])].map(String).sort(), disabled: Boolean(a.disabled) });
/**
 * The roster hash: SHA-256 over the canonical roster (version, quorum text, every approver's identity, key, Telegram id,
 * roles and status, sorted by id). Recorded in the ledger (roster_changed); a registry file that hashes differently is
 * not the roster the team agreed on.
 */
export function rosterHash({ version, quorum, approvers }) {
  return sha256(canonical({ t: 'leeway-roster', v: 1, version: Number(version), quorum: String(quorum ?? ''), approvers: [...approvers].map(rosterEntryView).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)) }));
}
/** What the owner signs for the first roster (genesis), and what `team log` checks it against. */
export const rosterPayload = (r) => ({ t: 'leeway-roster', v: 1, version: Number(r.version), hash: String(r.hash), prevRoster: r.prevRoster ?? null, quorum: String(r.quorum ?? ''), approvers: [...r.approvers].map(rosterEntryView).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)) });

export const fingerprint = (b64) => { try { return sha256(Buffer.from(String(b64).trim(), 'base64')).toUpperCase().slice(0, 16).match(/../g).join(':'); } catch { return '?'; } };

function publicKeyOf(b64) {
  try {
    const k = crypto.createPublicKey({ key: Buffer.from(String(b64), 'base64'), format: 'der', type: 'spki' });
    return k.asymmetricKeyType === 'ed25519' ? k : null;
  } catch { return null; }
}
function verifyEd25519(payload, key, sig) {
  try { return Boolean(key) && crypto.verify(null, Buffer.from(canonical(payload)), key, Buffer.from(String(sig), 'base64')); } catch { return false; }
}

/** Parses a ledger export: JSONL text, a JSON array, or an array of entries. */
export function parseLedger(input) {
  if (Array.isArray(input)) return input;
  const text = String(input ?? '').replace(/^\uFEFF/, '').trim();
  if (text.startsWith('[')) return JSON.parse(text);
  return text.split('\n').filter((s) => s.trim()).map((s) => JSON.parse(s));
}

/**
 * Reads the team entries of a ledger (entries as parseLedger gives them) and checks what can be checked offline.
 * @returns {{chain: {ok: boolean, entries: number, firstBadSeq?: number, error?: string, head: string},
 *            rosters: object[], requests: object[], votes: object[], refused: object[], summary: object}}
 */
export function readTeamLog(entries, { ownerKey = null, now = Date.now() } = {}) {
  const list = Array.isArray(entries) ? entries : [];
  // the hash chain, like policy.js verifyLedger; a bad seq is named only when it is an integer (never the entry's own text)
  const chain = { ok: true, entries: list.length, head: GENESIS };
  let prev = GENESIS;
  for (let i = 0; i < list.length; i++) {
    const e = list[i];
    const why = !e || typeof e !== 'object' ? 'entry is not an object' : e.seq !== i + 1 ? `expected seq ${i + 1}, found ${Number.isSafeInteger(e.seq) ? e.seq : 'a seq that is not an integer'}` : e.prev !== prev ? 'prev does not match the hash of the previous entry' : e.hash !== entryHash(e) ? 'hash does not match the entry' : null;
    if (why) { Object.assign(chain, { ok: false, firstBadSeq: i + 1, error: why, head: prev }); break; }
    prev = e.hash; chain.head = prev;
  }
  const ok = chain.ok ? list : list.slice(0, (chain.firstBadSeq ?? 1) - 1);
  const ownerPub = ownerKey ? publicKeyOf(ownerKey) : null;

  // rosters in order; the roster in force at a seq is the latest roster_changed before it
  const rosters = [];
  let anchor = 'none'; // verified | wrong-key | unverified | none: the genesis owner signature
  const rosterAt = (seq) => { let r = null; for (const x of rosters) { if (x.seq < seq) r = x; else break; } return r; };
  const requests = new Map(), votes = [], refused = [], disabled = [];
  const needOf = (id) => requests.get(id);
  for (const e of ok) {
    if (e.kind === 'roster_changed' && Array.isArray(e.approvers)) {
      const r = { seq: e.seq, at: e.at, version: e.version, hash: e.rosterHash, prevRoster: e.prevRoster ?? null, quorum: e.quorum ?? '', approvers: e.approvers.map(rosterEntryView), change: e.change ?? null, approval: e.approval ?? null, by: e.by ?? null, checks: [] };
      const want = rosterHash({ version: r.version, quorum: r.quorum, approvers: r.approvers });
      r.checks.push({ name: 'roster hash', ok: want === r.hash, detail: want === r.hash ? r.hash.slice(0, 16) : `recorded ${String(r.hash).slice(0, 16)}, computed ${want.slice(0, 16)}` });
      const before = rosters.at(-1);
      r.checks.push({ name: 'chained to the previous roster', ok: (before?.hash ?? null) === r.prevRoster && (before ? before.version + 1 === r.version : r.version === 1), detail: before ? `v${before.version} -> v${r.version}` : 'genesis' });
      // the genesis owner signature is the only thing that binds a ledger to a team: a self-consistent ledger can be
      // fabricated with any keys. Without a pinned owner key it is reported as unverified (never as checked)
      if (!before) {
        if (e.proof?.via === 'owner') { const good = ownerPub ? verifyEd25519(rosterPayload({ ...r, hash: r.hash }), ownerPub, e.proof.sig) : null; anchor = good === null ? 'unverified' : good ? 'verified' : 'wrong-key'; r.checks.push({ name: 'owner signature', ok: good, detail: good === null ? 'NOT CHECKED: pass --owner-key <public key> to check this ledger belongs to your team' : good ? 'verified against the given owner key' : 'does not verify against the given owner key: this ledger was not started by your owner' }); }
        else { anchor = 'none'; r.checks.push({ name: 'owner signature', ok: null, detail: 'the first roster is not owner-signed (no owner key at team init): nothing binds this ledger to a team beyond its contents' }); }
      }
      if (r.approval) {
        // the votes that carried this change: key-signed, by active approvers of the roster before it, counted per rule
        // of the recorded requirement (N distinct voters holding the role), as the live tally does
        const vs = votes.filter((v) => v.subject === 'approval' && v.target === r.approval && v.decision === 'approve' && v.signature === 'verified');
        const voters = [...new Set(vs.map((v) => v.approver))].filter((id) => before?.approvers.some((a) => a.id === id && !a.disabled));
        const req = needOf(r.approval);
        const roleOf = (id) => before?.approvers.find((a) => a.id === id)?.roles ?? [];
        const need = req?.need?.length ? req.need : null;
        const short = (need ?? []).filter((n) => voters.filter((id) => !n.role || roleOf(id).includes(String(n.role))).length < (Number(n.n) || 1));
        const ok = Boolean(before) && voters.length > 0 && voters.length === new Set(vs.map((v) => v.approver)).size && need != null && short.length === 0;
        r.checks.push({ name: 'approved by the previous roster', ok, detail: `${voters.length} verified key vote(s): ${voters.join(', ') || 'none'}${need ? ` · needs ${need.map((n) => `${n.key}=${n.n}${n.role ? `@${n.role}` : ''}`).join(';')}` : ' · no recorded requirement'}${short.length ? ` · short: ${short.map((n) => `${n.key}${n.role ? `@${n.role}` : ''}`).join(', ')}` : ''}` });
      } else if (before) r.checks.push({ name: 'approved by the previous roster', ok: false, detail: 'no request recorded for this change' });
      rosters.push(r);
      continue;
    }
    if (e.kind === 'approval_quorum' && typeof e.approval === 'string') {
      requests.set(e.approval, { seq: e.seq, at: e.at, id: e.approval, paramsHash: e.paramsHash, useBy: e.useBy ?? null, need: Array.isArray(e.need) ? e.need : [], agentId: e.agentId ?? null, decision: null, votes: [] });
      continue;
    }
    if (e.kind === 'approval_vote' && typeof e.target === 'string') {
      const r = rosterAt(e.seq);
      const ap = r?.approvers.find((a) => a.id === e.approver) ?? null;
      const v = { seq: e.seq, at: e.at, subject: e.subject, target: e.target, approver: String(e.approver), decision: e.decision, via: e.via, agentId: e.agentId ?? null, roster: r?.version ?? null, signature: 'unverifiable', detail: '' };
      if (e.via === 'telegram') { v.signature = 'attested'; v.detail = 'Telegram attestation (server HMAC): not checkable offline'; }
      else if (typeof e.sig !== 'string') v.detail = 'no signature in the ledger (0.9 entry)';
      else if (sigHash(e.sig) !== e.sigHash) { v.signature = 'invalid'; v.detail = 'sig does not match sigHash'; }
      else if (!r) v.detail = 'no roster recorded before this vote';
      else if (!ap) { v.signature = 'invalid'; v.detail = `${e.approver} is not in roster v${r.version}`; }
      else if (ap.disabled) { v.signature = 'invalid'; v.detail = `${e.approver} was disabled in roster v${r.version}`; }
      else if ((e.useBy === undefined || typeof e.bound !== 'string') && !(e.subject === 'approval' && needOf(e.target))) v.detail = 'the hash or use-by time the vote covers is not in the ledger (0.9 entry)';
      else {
        const useBy = e.useBy !== undefined ? e.useBy : needOf(e.target)?.useBy ?? null;
        const bound = typeof e.bound === 'string' ? e.bound : needOf(e.target)?.paramsHash;
        const good = verifyEd25519(votePayload({ subject: e.subject, id: e.target, hash: bound, useBy, decision: e.decision, approver: e.approver, via: 'key' }), publicKeyOf(ap.publicKey), e.sig);
        v.signature = good ? 'verified' : 'invalid';
        v.detail = good ? `Ed25519 by ${e.approver} (${fingerprint(ap.publicKey)})` : 'signature does not verify against the roster key';
      }
      votes.push(v);
      needOf(e.target)?.votes.push(v);
      continue;
    }
    if (e.kind === 'approval_decided' && typeof e.approval === 'string') { const q = needOf(e.approval); if (q) q.decision = { seq: e.seq, at: e.at, decision: e.decision, by: e.by ?? null }; continue; }
    if (e.kind === 'approver_disabled' && typeof e.approver === 'string') { disabled.push({ seq: e.seq, at: e.at, approver: e.approver, by: e.by ?? null }); continue; }
    if (e.kind === 'vote_refused') refused.push({ seq: e.seq, at: e.at, target: e.approval ?? e.target ?? null, approver: e.approver ?? null, reason: e.reason ?? null, by: e.by ?? null, dropped: e.dropped ?? null });
  }
  const reqs = [...requests.values()];
  const summary = {
    rosters: rosters.length, rosterChecksFailed: rosters.flatMap((r) => r.checks).filter((c) => c.ok === false).length,
    requests: reqs.length, decided: reqs.filter((r) => r.decision).length,
    votes: votes.length, verified: votes.filter((v) => v.signature === 'verified').length, attested: votes.filter((v) => v.signature === 'attested').length, invalid: votes.filter((v) => v.signature === 'invalid').length, unverifiable: votes.filter((v) => v.signature === 'unverifiable').length,
    refused: refused.length, disabled: disabled.length,
  };
  // `ok` is internal consistency; `anchor` says whether the ledger is bound to your owner (verified only with --owner-key)
  return { chain, rosters, requests: reqs, votes, refused, disabled, summary, anchor, ok: chain.ok && summary.invalid === 0 && summary.rosterChecksFailed === 0, now };
}

const t = (iso) => String(iso ?? '').replace('T', ' ').slice(0, 19);
/** The team log as text lines, newest last. */
export function formatTeamLog(log, { limit = 200 } = {}) {
  const out = [];
  out.push(`ledger: ${log.chain.entries} entries, chain ${log.chain.ok ? 'ok' : `BROKEN at entry ${log.chain.firstBadSeq} (${log.chain.error})`}, head ${log.chain.head.slice(0, 16)}…`);
  for (const r of log.rosters) {
    out.push(`${t(r.at)}  roster v${r.version}  ${r.hash.slice(0, 16)}…  ${r.change ? describeChange(r.change) : 'genesis'}${r.approval ? ` (request ${r.approval})` : ''}${r.by ? ` by ${r.by}` : ''}`);
    out.push(`    quorum ${r.quorum || '(none)'} · approvers ${r.approvers.map((a) => `${a.id}${a.disabled ? ' (disabled)' : ''}${a.roles.length ? ` [${a.roles.join(',')}]` : ''}`).join(', ')}`);
    for (const c of r.checks) out.push(`    ${c.ok === true ? '✓' : c.ok === false ? '✕' : '-'} ${c.name}${c.detail ? `: ${c.detail}` : ''}`);
  }
  const rows = [];
  for (const q of log.requests) {
    rows.push({ seq: q.seq, line: `${t(q.at)}  request ${q.id}${q.agentId ? ` (agent ${q.agentId})` : ''}  needs ${q.need.map((n) => `${n.key}=${n.n}${n.role ? `@${n.role}` : ''}${n.via === 'key' ? ' via:key' : ''}`).join(';') || '?'}${q.useBy ? `  use by ${t(q.useBy)}` : ''}` });
    for (const v of q.votes) rows.push({ seq: v.seq, line: `${t(v.at)}    ${v.decision === 'approve' ? 'approve' : 'deny   '} by ${v.approver} via ${v.via}  ${v.signature}${v.detail ? ` (${v.detail})` : ''}` });
    if (q.decision) rows.push({ seq: q.decision.seq, line: `${t(q.decision.at)}    decided: ${q.decision.decision}${q.decision.by ? ` by ${q.decision.by}` : ''}` });
  }
  for (const v of log.votes.filter((v) => v.subject !== 'approval')) rows.push({ seq: v.seq, line: `${t(v.at)}  ${v.subject} ${v.target}: ${v.decision} by ${v.approver} via ${v.via}  ${v.signature}${v.detail ? ` (${v.detail})` : ''}` });
  for (const d of log.disabled) rows.push({ seq: d.seq, line: `${t(d.at)}  approver ${d.approver} disabled${d.by ? ` by ${d.by}` : ''}` });
  for (const r of log.refused) rows.push({ seq: r.seq, line: `${t(r.at)}  vote refused${r.target ? ` on ${r.target}` : ''}${r.approver ? ` from ${r.approver}` : ''}: ${r.reason ?? '?'}${r.by ? ` (${r.by})` : ''}${r.dropped ? ` · +${r.dropped} more` : ''}` });
  rows.sort((a, b) => a.seq - b.seq);
  if (rows.length > limit) out.push(`… ${rows.length - limit} older line(s) not shown`);
  for (const r of rows.slice(-limit)) out.push(r.line);
  const s = log.summary;
  out.push(`votes: ${s.votes} (${s.verified} verified by key, ${s.attested} Telegram attestations, ${s.invalid} invalid, ${s.unverifiable} unverifiable) · requests ${s.requests} (${s.decided} decided) · rosters ${s.rosters}${s.rosterChecksFailed ? ` (${s.rosterChecksFailed} check(s) failed)` : ''} · refused votes ${s.refused}`);
  if (!log.ok) out.push('PROBLEMS FOUND: see the lines marked invalid or ✕');
  else if (log.anchor === 'unverified') out.push('UNVERIFIED GENESIS: the ledger is internally consistent, but its first roster carries an owner signature that was NOT checked. Pass --owner-key <public key> to check this ledger belongs to your team (a self-consistent ledger can be fabricated with any keys)');
  else if (log.anchor === 'none') out.push('OK (internal consistency only): every key-signed vote verifies against the roster in force when it was cast; the first roster is not owner-signed, so nothing binds this ledger to a team');
  else out.push('OK: the first roster is signed by your owner key and every key-signed vote verifies against the roster in force when it was cast');
  return out;
}
export function describeChange(c) {
  if (!c || typeof c !== 'object') return 'change';
  if (c.op === 'add') return `add approver ${c.id}${c.name && c.name !== c.id ? ` ("${c.name}")` : ''}${c.roles?.length ? ` [${c.roles.join(',')}]` : ''}${c.telegram ? ` telegram ${c.telegram}` : ''}${c.publicKey ? ` key ${fingerprint(c.publicKey)}` : ''}`;
  if (c.op === 'remove') return `remove approver ${c.id}`;
  if (c.op === 'quorum') return `quorum -> ${c.quorum}`;
  if (c.op === 'init') return 'genesis';
  return String(c.op ?? 'change');
}
