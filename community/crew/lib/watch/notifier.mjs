// Telegram delivery for Wallet Watch: a sendMessage wrapper with rate limiting, for the official bot (@LeewayProBot).
// The bot token comes from env CREW_BOT_TOKEN only; it is used to build the API URL and never appears in a log line,
// an error message or a return value.
//
// Limits (Telegram Bot API): about 30 messages a second overall and about one a second per chat. Each chat has its own
// queue (messages to one chat leave in order, perChatGapMs apart), so different chats are served concurrently and one
// busy chat never holds up the others; every message also takes a global slot globalGapMs apart. A 429 answer is
// retried after its retry_after (and slows the global pace); network errors and 5xx answers are retried with backoff;
// 403 (the user blocked the bot) and 400 are not retried, and a chat that answered 403 gets nothing more for
// blockedHoldMs (queued messages to it return { blocked: true } without a call).

const sleepReal = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * @param {object} [o]
 * @param {string} [o.token]          default: env CREW_BOT_TOKEN
 * @param {Function} [o.fetchImpl]
 * @returns {{send(chatId, text, buttons?): Promise<{ok:true, messageId:number}|{ok:false, error:string, blocked?:boolean}>, stats:object}}
 */
export function makeNotifier({
  token = process.env.CREW_BOT_TOKEN, fetchImpl = globalThis.fetch, globalGapMs = 40, perChatGapMs = 1100, maxRetries = 3,
  blockedHoldMs = 10 * 60_000, sleep = sleepReal, now = Date.now, log = () => {},
} = {}) {
  if (!token || !/^\d+:[A-Za-z0-9_-]{20,}$/.test(String(token).trim())) throw new Error('CREW_BOT_TOKEN is missing or malformed');
  const api = `https://api.telegram.org/bot${String(token).trim()}/sendMessage`;
  let globalNext = 0;
  const queues = new Map(); // chatId -> tail promise
  const chatNext = new Map();
  const blocked = new Map(); // chatId -> until
  const stats = { sent: 0, failed: 0, retries: 0, rateLimited: 0 };

  async function once(body) {
    let res;
    try {
      res = await fetchImpl(api, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
    } catch (e) {
      return { ok: false, retry: true, error: `network error (${e?.name || 'error'})` };
    }
    let j = null;
    try { j = await res.json(); } catch { /* handled below */ }
    if (j?.ok) return { ok: true, messageId: j.result?.message_id ?? null };
    const desc = String(j?.description || `HTTP ${res.status}`).replace(/bot\d+:[A-Za-z0-9_-]+/g, 'bot<token>').slice(0, 160);
    if (res.status === 429 || j?.error_code === 429) return { ok: false, retry: true, rateLimited: true, retryAfterMs: Math.min(300, Number(j?.parameters?.retry_after) || 5) * 1000, error: `telegram 429: ${desc}` };
    if (res.status === 403) return { ok: false, retry: false, blocked: true, error: `telegram 403: ${desc}` };
    if (res.status >= 500) return { ok: false, retry: true, error: `telegram ${res.status}: ${desc}` };
    return { ok: false, retry: false, error: `telegram ${res.status}: ${desc}` };
  }

  /** Waits for this chat's turn and for a global slot (slots are handed out in order, globalGapMs apart). */
  async function turn(chatId) {
    const own = (chatNext.get(chatId) ?? 0) - now();
    if (own > 0) await sleep(own);
    const t = now();
    const at = Math.max(t, globalNext);
    globalNext = at + globalGapMs;
    if (at > t) await sleep(at - t);
    chatNext.set(chatId, now() + perChatGapMs);
    if (chatNext.size > 10_000) for (const [k, v] of chatNext) if (v < now()) chatNext.delete(k);
  }

  async function deliver(chatId, text, buttons) {
    if ((blocked.get(chatId) ?? 0) > now()) return { ok: false, error: 'telegram 403: the chat blocked the bot', blocked: true };
    const body = {
      chat_id: chatId, text, parse_mode: 'HTML', link_preview_options: { is_disabled: true },
      ...(buttons?.length && { reply_markup: { inline_keyboard: buttons.map((row) => row.map((b) => (b.web_app ? { text: String(b.text).slice(0, 60), web_app: { url: String(b.web_app.url) } } : { text: String(b.text).slice(0, 60), url: b.url }))) } }),
    };
    for (let attempt = 0; ; attempt++) {
      await turn(chatId);
      const r = await once(body);
      if (r.ok) { stats.sent++; return { ok: true, messageId: r.messageId }; }
      if (!r.retry || attempt >= maxRetries) {
        stats.failed++;
        log(`notifier: ${r.error}`);
        if (r.blocked) { blocked.set(chatId, now() + blockedHoldMs); if (blocked.size > 10_000) for (const [k, v] of blocked) if (v < now()) blocked.delete(k); }
        return { ok: false, error: r.error, ...(r.blocked && { blocked: true }) };
      }
      stats.retries++;
      if (r.rateLimited) stats.rateLimited++;
      const ms = r.retryAfterMs ?? 1000 * 2 ** attempt;
      if (r.rateLimited) globalNext = Math.max(globalNext, now() + ms);
      await sleep(ms);
    }
  }

  return {
    stats,
    /** Queued per chat: one chat's messages leave in order; different chats go out concurrently, within the limits. */
    send(chatId, text, buttons) {
      if (chatId === null || chatId === undefined || chatId === '') return Promise.resolve({ ok: false, error: 'no chat id' });
      const key = String(chatId);
      const run = (queues.get(key) || Promise.resolve()).then(() => deliver(chatId, text, buttons));
      const tail = run.catch(() => {});
      queues.set(key, tail);
      tail.then(() => { if (queues.get(key) === tail) queues.delete(key); });
      return run;
    },
  };
}
