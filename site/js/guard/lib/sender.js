// GENERATED from extension/lib/sender.js by `npm run sync-site`. Do not edit here.
// Who sent a runtime message. Messages that change Guard's settings or wipe its local data ('set',
// 'forget-recipients'), and the popup's address check ('check': its answer says whether an address imitates one you
// used, and it reaches the network), are taken only from Guard's own extension pages (the popup, or a Guard page open in
// a tab), never from a content script: the content script runs inside every web page, so a page that gets hold of it
// must not be able to turn Guard off, pause it for a site, clear the look-alike memory or probe it. A content script's sender URL is the
// web page's; an extension page's starts with Guard's own base URL (runtime.getURL('')). Without a runtime that can say
// what its base URL is, the answer is no. Pure: the runtime is passed in. Tests: test/lists.test.mjs.

/** The message types only Guard's own extension pages may send. */
export const PRIVILEGED = new Set(['set', 'forget-recipients', 'check']);

/** True when `sender` (a runtime.MessageSender) is one of this extension's own pages. */
export function fromExtensionPage(sender, runtime) {
  let base = '';
  try { base = String(runtime?.getURL?.('') ?? ''); } catch { base = ''; }
  if (!/^[a-z-]*extension:\/\/[^/?#]+\/$/.test(base) || !runtime?.id || sender?.id !== runtime.id) return false;
  return typeof sender?.url === 'string' && sender.url.startsWith(base);
}

/** True when `msg` may be handled for `sender`: an unprivileged type from anyone, a privileged one from an extension page only. */
export const allowedFrom = (msg, sender, runtime) => !PRIVILEGED.has(msg?.type) || fromExtensionPage(sender, runtime);
