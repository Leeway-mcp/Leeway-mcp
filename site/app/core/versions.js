// Which leeway-mcp the app's features need, in one place. The Mini App ships together with leeway-mcp 1.10: phone
// pairing (`leeway-mcp console pair`), the relay protocol the Owner Console speaks and the weekly owner digest come with
// 1.10. Until 1.10 is on npm the app says "needs leeway-mcp 1.10 or later" and never presents an older release as
// enough for them. Pure: no DOM, tested in node (core/test/data.test.mjs).
export const CONSOLE_SINCE = '1.10';
export const DIGEST_SINCE = '1.10';
/** "Needs leeway-mcp 1.10 or later" (the Console, pairing, Setup's last step). */
export const NEEDS_CONSOLE = `Needs leeway-mcp ${CONSOLE_SINCE} or later`;

const parts = (v) => { const m = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(String(v ?? '')); return m ? [Number(m[1]), Number(m[2]), Number(m[3] || 0)] : null; };
/** True when release `v` (e.g. '1.9.0') has what `since` (e.g. '1.10') needs; false for an unreadable version. */
export function meets(v, since = CONSOLE_SINCE) {
  const a = parts(v), b = parts(since);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return true;
}
