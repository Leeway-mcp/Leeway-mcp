// Which leeway-mcp the app's features need, in one place. Phone pairing (`leeway-mcp console pair`), the relay protocol
// the Owner Console speaks, the weekly owner digest, the Agent Passport and the agent templates (`leeway-mcp template`,
// `init --template`) were built as leeway-mcp 1.10, which never reached npm on its own: they ship first in 1.14.0. The
// app went live on 1.9.1: while 1.14 is not on npm it says "arrives with leeway-mcp 1.14" (never "needs 1.14 or later",
// which reads as if 1.14 could be installed), and never presents an older release as enough for them. Once 1.14.0 is
// published, SINCE_ON_NPM turns true together with app/release.json (home/test/model.test.mjs ties the two).
// Pure: no DOM, tested in node.
export const CONSOLE_SINCE = '1.14';
export const DIGEST_SINCE = '1.14';
export const PASSPORT_SINCE = '1.14';
export const TEMPLATES_SINCE = '1.14';
/** True once the release that brings CONSOLE_SINCE (and the digest and passport) is on npm. */
export const SINCE_ON_NPM = false;
/** One sentence each, for the Console, pairing and Setup's last step, the digest line and the passport. */
export const NEEDS_CONSOLE = SINCE_ON_NPM ? `Needs leeway-mcp ${CONSOLE_SINCE} or later` : `Pairing arrives with leeway-mcp ${CONSOLE_SINCE}`;
export const CONSOLE_PAIR_NOTE = SINCE_ON_NPM ? `${NEEDS_CONSOLE} on your machine: older releases have no console pair command.`
  : `${NEEDS_CONSOLE}. The release on npm today has no console pair command yet; the offline preview works now.`;
export const NEEDS_DIGEST = SINCE_ON_NPM ? `Needs leeway-mcp ${DIGEST_SINCE} or later.` : `Arrives with leeway-mcp ${DIGEST_SINCE}.`;
export const NEEDS_PASSPORT = SINCE_ON_NPM ? '' : `Agent Passport arrives with leeway-mcp ${PASSPORT_SINCE}.`;

const parts = (v) => { const m = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(String(v ?? '')); return m ? [Number(m[1]), Number(m[2]), Number(m[3] || 0)] : null; };
/** True when release `v` (e.g. '1.9.0') has what `since` (e.g. '1.10') needs; false for an unreadable version. */
export function meets(v, since = CONSOLE_SINCE) {
  const a = parts(v), b = parts(since);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return true;
}
