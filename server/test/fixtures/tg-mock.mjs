// Test fixture (node --import): a stand-in for the Telegram Bot API. Every fetch to https://api.telegram.org is answered
// here from a JSON state file (TG_MOCK_STATE), so several processes of one test see the same chat; any other URL is
// refused (the tests that use it run offline). Never contacts Telegram, whatever token is configured.
//   state: { down: bool, pinRefused: bool, pinned: <message>|null, messages: {<id>: <message>}, nextId, calls: [{method, body}] }
// getUpdates is opt-in: with neither `pollError` nor `updates` in the state it waits 500 ms and returns nothing, and
// writes nothing. With them (telegram-poll.js): `pollError: 409` answers like Telegram does when another process polls
// the same token (any other number is that HTTP error), `updates: [...]` are delivered once (update_id >= offset), and
// every poll is counted in `polls` with its offset in `pollOffsets`.
import fs from 'node:fs';

const FILE = process.env.TG_MOCK_STATE;
const read = () => { try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { return { down: false, pinned: null, messages: {}, nextId: 100, calls: [] }; } };
const write = (s) => fs.writeFileSync(FILE, JSON.stringify(s));
const answer = (o) => new Response(JSON.stringify(o), { status: 200, headers: { 'content-type': 'application/json' } });

globalThis.fetch = async (url, init = {}) => {
  const u = String(url instanceof Request ? url.url : url);
  const m = /^https:\/\/api\.telegram\.org\/bot([^/]*)\/(\w+)$/.exec(u);
  if (!m) throw new Error(`offline test: ${u.slice(0, 60)} refused`);
  const method = m[2];
  const body = init.body ? JSON.parse(String(init.body)) : {};
  if (method === 'getUpdates') {
    const s = FILE ? read() : null;
    if (s && (s.pollError != null || s.updates)) {
      s.polls = (s.polls ?? 0) + 1;
      (s.pollOffsets ??= []).push(body.offset ?? 0);
      if (s.pollError != null) {
        write(s);
        const description = s.pollError === 409 ? 'Conflict: terminated by other getUpdates request; make sure that only one bot instance is running' : 'Bad Gateway';
        return new Response(JSON.stringify({ ok: false, error_code: s.pollError, description }), { status: s.pollError, headers: { 'content-type': 'application/json' } });
      }
      const due = (s.updates ?? []).filter((u) => u.update_id >= (body.offset ?? 0));
      s.updates = [];
      write(s);
      if (due.length) return answer({ ok: true, result: due });
    }
    await new Promise((ok) => setTimeout(ok, 500));
    return answer({ ok: true, result: [] });
  }
  if (!FILE) throw new Error('TG_MOCK_STATE is not set');
  const s = read();
  s.calls.push({ method, body: method === 'getUpdates' ? {} : body });
  if (s.down) { write(s); throw new TypeError('fetch failed (mock: Telegram down)'); }
  const botId = Number(m[1].split(':')[0]);
  let out;
  if (method === 'getChat') out = { ok: true, result: { id: Number(body.chat_id), type: 'private', ...(s.pinned && { pinned_message: s.pinned }) } };
  else if (method === 'getMe') out = { ok: true, result: { id: botId, is_bot: true, username: 'mock_leeway_bot' } };
  else if (method === 'sendMessage') {
    const msg = { message_id: s.nextId++, from: { id: botId, is_bot: true }, chat: { id: Number(body.chat_id) }, date: 0, text: body.text };
    s.messages[msg.message_id] = msg;
    out = { ok: true, result: msg };
  } else if (method === 'pinChatMessage' && s.pinRefused) out = { ok: false, description: 'Bad Request: not enough rights to manage pinned messages in the chat' };
  else if (method === 'pinChatMessage') {
    const msg = s.messages[body.message_id];
    if (msg) s.pinned = msg;
    out = msg ? { ok: true, result: true } : { ok: false, description: 'Bad Request: message to pin not found' };
  } else if (method === 'editMessageText') {
    const msg = s.messages[body.message_id];
    if (!msg) out = { ok: false, description: 'Bad Request: message to edit not found' };
    else if (msg.text === body.text) out = { ok: false, description: 'Bad Request: message is not modified' };
    else {
      msg.text = body.text;
      if (s.pinned?.message_id === msg.message_id) s.pinned = msg;
      out = { ok: true, result: msg };
    }
  } else out = { ok: true, result: true };
  write(s);
  return answer(out);
};
