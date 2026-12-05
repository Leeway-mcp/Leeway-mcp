// Telegram delivery for Wallet Watch: a sendMessage wrapper with rate limiting, for the official bot (@LeewayProBot).
// The bot token comes from env CREW_BOT_TOKEN only; it is used to build the API URL and never appears in a log line,
// an error message or a return value.
//
// Limits (Telegram Bot API): about 30 messages a second overall and about one a second per chat. Messages to one chat
// are spaced perChatGapMs apart, all messages globalGapMs apart. A 429 answer is retried after its retry_after;
// network errors and 5xx answers are retried with backoff; 403 (the user blocked the bot) and 400 are not retried.

const sleepReal = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * @param {object} [o]
 * @param {string} [o.token]          default: env CREW_BOT_TOKEN
 * @param {Function} [o.fetchImpl]
 * @returns {{send(chatId, text, buttons?): Promise<{ok:true, messageId:number}|{ok:false, error:string, blocked?:boolean}>, stats:object}}
 */
export function makeNotifier({
  token = process.env.CREW_BOT_TOKEN, fetchImpl = globalThis.fetch, globalGapMs = 40, perChatGapMs = 1100, maxRetries = 3,
  sleep = sleepReal, now = Date.now, log = () => {},
} = {}) {
  if (!token || !/^\d+:[A-Za-z0-9_-]{20,}$/.test(String(token).trim())) throw new Error('CREW_BOT_TOKEN is missing or malformed');
  const api = `https://api.telegram.org/bot${String(token).trim()}/sendMessage`;
  let globalNext = 0;
  let queue = Promise.resolve();
  const chatNext = new Map();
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

  async function deliver(chatId, text, buttons) {
    const body = {
      chat_id: chatId, text, parse_mode: 'HTML', link_preview_options: { is_disabled: true },
      ...(buttons?.length && { reply_markup: { inline_keyboard: buttons.map((row) => row.map((b) => ({ text: String(b.text).slice(0, 60), url: b.url }))) } }),
    };
    for (let attempt = 0; ; attempt++) {
      const t = now();
      const wait = Math.max(globalNext - t, (chatNext.get(chatId) ?? 0) - t);
      if (wait > 0) await sleep(wait);
      globalNext = now() + globalGapMs;
      chatNext.set(chatId, now() + perChatGapMs);
      if (chatNext.size > 10_000) for (const [k, v] of chatNext) if (v < now()) chatNext.delete(k);
      const r = await once(body);
      if (r.ok) { stats.sent++; return { ok: true, messageId: r.messageId }; }
      if (!r.retry || attempt >= maxRetries) {
        stats.failed++;
        log(`notifier: ${r.error}`);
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
    /** Queued: messages leave one at a time, in order, within the limits above. */
    send(chatId, text, buttons) {
      if (chatId === null || chatId === undefined || chatId === '') return Promise.resolve({ ok: false, error: 'no chat id' });
      const run = queue.then(() => deliver(chatId, text, buttons));
      queue = run.catch(() => {});
      return run;
    },
  };
}
