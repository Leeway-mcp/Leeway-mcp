// Weekly summary opt-ins, in crew.db (the store's own SQLite file), in a table of their own. A row exists only while the
// member has the digest ON; turning it off deletes the row. member_id references members(id) ON DELETE CASCADE, and the
// store runs with foreign_keys=ON and secure_delete=ON, so /delete (store.deleteMemberByTg) erases it with the member.
// Columns: when it was turned on, the last week sent (the week key, see scheduler.mjs), when, and the week a send is in
// flight for (set before the Telegram call, so a crash between the call and the bookkeeping never sends a week twice).

export const DIGEST_SCHEMA = `
CREATE TABLE IF NOT EXISTS digest_subs(
  member_id TEXT PRIMARY KEY REFERENCES members(id) ON DELETE CASCADE,
  on_since INTEGER NOT NULL, last_week TEXT, last_sent_at INTEGER,
  sending_week TEXT, attempts INTEGER NOT NULL DEFAULT 0, attempts_week TEXT);`;
const WEEK_RE = /^\d{4}-\d{2}-\d{2}$/;

/** @param {object} store  lib/store.mjs openStore() result (uses store.db only) */
export function createDigestStore(store, { now = Date.now } = {}) {
  const db = store.db;
  db.exec(DIGEST_SCHEMA);
  const q = (sql) => db.prepare(sql);
  const view = (r) => (r ? { memberId: r.member_id, onSince: Number(r.on_since), lastWeek: r.last_week ?? null, lastSentAt: r.last_sent_at ?? null, sendingWeek: r.sending_week ?? null, attempts: Number(r.attempts || 0), attemptsWeek: r.attempts_week ?? null } : null);
  const get = (memberId) => view(q('SELECT * FROM digest_subs WHERE member_id = ?').get(String(memberId)));
  /** Turns the digest on (skipWeek: the week key already passed, so turning it on never sends a gone week at once). */
  function turnOn(memberId, skipWeek = null) {
    if (skipWeek !== null && !WEEK_RE.test(skipWeek)) throw new Error('bad week key');
    const cur = get(memberId);
    if (cur) return cur;
    q('INSERT INTO digest_subs(member_id, on_since, last_week) VALUES (?, ?, ?)').run(String(memberId), now(), skipWeek);
    return get(memberId);
  }
  const turnOff = (memberId) => q('DELETE FROM digest_subs WHERE member_id = ?').run(String(memberId)).changes > 0;
  /** Opted-in members not done for `week`, oldest opt-in first, with the member's chat and block state. */
  const dueFor = (week) => q(`SELECT s.*, m.chat_id, m.bot_blocked_at, m.tg_user_id FROM digest_subs s JOIN members m ON m.id = s.member_id
    WHERE (s.last_week IS NULL OR s.last_week <> ?) AND (s.sending_week IS NULL OR s.sending_week <> ?) ORDER BY s.on_since, s.member_id`).all(week, week)
    .map((r) => ({ ...view(r), chatId: r.chat_id, tgUserId: r.tg_user_id, botBlocked: r.bot_blocked_at !== null && r.bot_blocked_at !== undefined }));
  const markSending = (memberId, week) => q('UPDATE digest_subs SET sending_week = ? WHERE member_id = ?').run(week, String(memberId)).changes > 0;
  /** Done for the week: sent, or given up (blocked, too many failures). */
  const markDone = (memberId, week, sentAt = null) => q('UPDATE digest_subs SET last_week = ?, last_sent_at = COALESCE(?, last_sent_at), sending_week = NULL, attempts = 0, attempts_week = NULL WHERE member_id = ?').run(week, sentAt, String(memberId)).changes > 0;
  /** A failed try: the in-flight mark is lifted, the attempt counted for that week. -> attempts so far */
  function markFailed(memberId, week) {
    const cur = get(memberId); if (!cur) return 0;
    const n = (cur.attemptsWeek === week ? cur.attempts : 0) + 1;
    q('UPDATE digest_subs SET sending_week = NULL, attempts = ?, attempts_week = ? WHERE member_id = ?').run(n, week, String(memberId));
    return n;
  }
  const count = () => Number(q('SELECT COUNT(*) AS n FROM digest_subs').get().n);
  return { get, turnOn, turnOff, dueFor, markSending, markDone, markFailed, count };
}
