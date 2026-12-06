// Telegram release announcer for Leeway: builds the release post from the repo itself (CHANGELOG, release notes,
// burns.json), checks that npm's `latest` dist-tag is that version, and posts to the channel with a bot.
// No dependencies beyond Node 18+ (global fetch, FormData, Blob). Every dynamic string is HTML-escaped.
// The bot token is only ever read from the environment and is redacted from everything this module prints.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { burnSummary } from '../burns/snapshot.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(HERE, '..', '..');
export const DEFAULT_STATE = path.join(HERE, 'announced.json');
export const PACKAGE = 'leeway-mcp';
export const REGISTRY = 'https://registry.npmjs.org';
export const TELEGRAM_API = 'https://api.telegram.org';
export const DEFAULT_CHAT = '@leewaymcp';
export const INSTALL = 'npx -y leeway-mcp@latest';
export const SITE = 'https://leeway.icu';
export const REPO_BLOB = 'https://github.com/Leeway-mcp/Leeway-mcp/blob/main';
export const CAPTION_LIMIT = 1024; // sendPhoto caption
export const MESSAGE_LIMIT = 4096; // sendMessage text
export const PHOTO_MAX_BYTES = 10 * 1024 * 1024;
export const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
export const EXIT = Object.freeze({ OK: 0, ERROR: 1, NOT_LATEST: 2, ALREADY: 3 });

export const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
/** Telegram counts UTF-16 code units; the raw HTML (tags included) is an upper bound of what it counts. */
export const tgLength = (s) => String(s).length;

/** The token from the environment: TELEGRAM_BOT_TOKEN, else BT (the owner's existing habit). */
export const resolveToken = (env = process.env) => env.TELEGRAM_BOT_TOKEN || env.BT || '';
export const resolveChat = (env = process.env) => env.TELEGRAM_CHAT || DEFAULT_CHAT;
/** Replace every occurrence of the token (and of the bot<token> URL form) with a placeholder. */
export function redact(s, token) {
  let out = String(s);
  if (token) out = out.split(token).join('<redacted>');
  return out.replace(/bot\d{5,}:[A-Za-z0-9_-]{20,}/g, 'bot<redacted>');
}

/* ---------- CHANGELOG ---------- */

const cleanMd = (s) => String(s)
  .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1') // links -> text
  .replace(/\*\*|__|`/g, '')
  .replace(/\s+/g, ' ')
  .trim();

/**
 * The CHANGELOG entry of one server version: { version, title, date, heading, sections: { added, changed, fixed } }
 * where each section is the list of its top-level bullets (raw markdown). Null when the version has no heading.
 * Only the "## Server" part is searched when it exists (the Guard extension has its own version numbers).
 */
export function parseChangelog(md, version) {
  const lines = String(md).split(/\r?\n/);
  let start = 0, end = lines.length;
  const server = lines.findIndex((l) => /^##\s+Server\b/.test(l));
  if (server >= 0) {
    start = server + 1;
    const next = lines.findIndex((l, i) => i > server && /^##\s/.test(l));
    if (next > 0) end = next;
  }
  const esc = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const headRe = new RegExp(`^###\\s+v?${esc}(?=\\s|$)(.*)$`);
  let h = -1, m = null;
  for (let i = start; i < end; i++) { m = headRe.exec(lines[i]); if (m) { h = i; break; } }
  if (h < 0) return null;
  let rest = m[1].trim().replace(/^[·:\-–—]\s*/, '');
  let date = null;
  const dm = /\s*\((\d{4}-\d{2}-\d{2})\)\s*$/.exec(rest);
  if (dm) { date = dm[1]; rest = rest.slice(0, dm.index).trim(); }
  const entry = { version, title: cleanMd(rest), date, heading: lines[h].replace(/^###\s+/, ''), sections: { added: [], changed: [], fixed: [], other: [] } };
  let cur = 'other'; // bullets before any #### or under other #### headings (older entries): a fallback only
  for (let i = h + 1; i < end; i++) {
    const l = lines[i];
    if (/^#{2,3}\s/.test(l)) break;
    const sub = /^####\s+(.+)$/.exec(l);
    if (sub) { const k = cleanMd(sub[1]).toLowerCase(); cur = /^added\b/.test(k) ? 'added' : /^changed\b/.test(k) ? 'changed' : /^fix(ed|es)\b/.test(k) ? 'fixed' : /^(upgrade|security|migration)/.test(k) ? null : 'other'; continue; }
    if (cur && /^[-*]\s+/.test(l)) entry.sections[cur].push(l.replace(/^[-*]\s+/, ''));
  }
  return entry;
}

const truncate = (s, n) => {
  if (s.length <= n) return s;
  let cut = s.slice(0, n - 1);
  // never split a surrogate pair (an emoji or other astral character): drop a dangling high surrogate
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  const sp = cut.lastIndexOf(' ');
  return (sp > n * 0.6 ? cut.slice(0, sp) : cut).replace(/[\s,;:.(-]+$/, '') + '…';
};

/** Short lead of one bullet: its bold lead-in (plus a short parenthetical right after it), else its first sentence. */
export function leadOf(bullet, max = 110) {
  const b = /^\*\*(.+?)\*\*\s*(.*)$/.exec(bullet.trim());
  // a one-word bold label ("**Firewall:** every answer ...") is a category, not a headline: use the sentence instead
  if (b && cleanMd(b[1]).split(' ').length >= 2) {
    let lead = cleanMd(b[1]).replace(/[.:;,]+$/, '');
    const paren = /^\(([^()]{1,70})\)/.exec(b[2]);
    if (paren && !/[(]/.test(lead.slice(-1))) lead += ` (${cleanMd(paren[1])})`;
    return { text: truncate(lead, max), bold: true };
  }
  const plain = cleanMd(bullet);
  const sentence = (/^(.+?[.!?])(\s|$)/.exec(plain) || [, plain])[1].replace(/[.]+$/, '');
  return { text: truncate(sentence, max), bold: false };
}

const STOP = new Set(['with', 'from', 'for', 'and', 'the', 'works', 'everywhere', 'preview', 'more']);
const SKIP = /\b(not announced|internal only)\b|\b(it|this|that|them)$/i;

/**
 * 3-5 bullets for the post: bold lead-ins first (the ones naming a topic of the title first, then the first of each
 * of Added / Changed / Fixed, then the rest), plain first sentences only to fill up; shown in CHANGELOG order.
 */
export function pickBullets(entry, { max = 5 } = {}) {
  const cands = [];
  const main = ['added', 'changed', 'fixed'];
  const secs = main.some((k) => entry.sections[k].length) ? main : ['other'];
  for (const sec of secs) entry.sections[sec].forEach((raw) => {
    const l = leadOf(raw);
    if (l.text && !SKIP.test(l.text) && !cands.some((c) => c.text.toLowerCase() === l.text.toLowerCase())) cands.push({ ...l, sec, order: cands.length });
  });
  const topics = entry.title.split(/,|\band\b|·/).map((t) => t.replace(/\([^)]*\)/g, '').toLowerCase().split(/[^a-z0-9.]+/).filter((w) => w.length >= 4 && !STOP.has(w))).filter((w) => w.length);
  const picked = [];
  const add = (c) => { if (c && !picked.includes(c) && picked.length < max) picked.push(c); };
  for (const words of topics) add(cands.find((c) => c.bold && !picked.includes(c) && words.every((w) => c.text.toLowerCase().includes(w))));
  for (const sec of ['added', 'changed', 'fixed']) if (!picked.some((c) => c.sec === sec)) add(cands.find((c) => c.bold && c.sec === sec));
  for (const c of cands) if (c.bold) add(c);
  for (const c of cands) add(c);
  return picked.sort((a, b) => a.order - b.order).map((c) => c.text);
}

/* ---------- the post ---------- */

export function releaseNotesPath(root, version) {
  const rel = `docs/releases/v${version}.md`;
  return fs.existsSync(path.join(root, rel)) ? rel : null;
}

export function loadBurnLine(file) {
  const s = burnSummary(JSON.parse(fs.readFileSync(file, 'utf8')));
  const day = s.updatedAt && /^\d{4}-\d{2}-\d{2}/.test(s.updatedAt) ? s.updatedAt.slice(0, 10) : null;
  return `Burned so far: <b>${escapeHtml(s.tokens)}</b> $LEEWAY, <b>${escapeHtml(s.pct)}</b> of total supply, ${escapeHtml(s.count)} burns (on-chain${day ? `, snapshot ${escapeHtml(day)}` : ''})`;
}

/** Image path → { path, type } after checking it exists, is a photo type and fits Telegram's photo limit. */
export function checkImage(file) {
  const ext = path.extname(file).toLowerCase();
  const type = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' }[ext];
  if (!type) throw new Error(`image must be .png, .jpg or .webp: ${file}`);
  let st; try { st = fs.statSync(file); } catch { throw new Error(`image not found: ${file}`); }
  if (!st.isFile()) throw new Error(`image is not a file: ${file}`);
  if (st.size > PHOTO_MAX_BYTES) throw new Error(`image is ${st.size} bytes; Telegram photos are limited to 10 MB`);
  return { path: file, type };
}

/**
 * The release post. opts: { root, version, image (path|null), burns (bool), burnsFile, changelog (md string) }.
 * Returns { text, method: 'sendPhoto'|'sendMessage', limit, image, bullets, entry }. Bullets are dropped from the end
 * (never below one), then the burn line, until the text fits the limit; otherwise it throws.
 */
export function buildPost(opts) {
  const root = opts.root || ROOT;
  const { version } = opts;
  if (!VERSION_RE.test(String(version))) throw new Error(`not a version: ${version}`);
  const md = opts.changelog ?? fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8');
  const entry = parseChangelog(md, version);
  if (!entry) throw new Error(`CHANGELOG.md has no "### ${version}" heading under "## Server"`);
  const image = opts.image ? checkImage(opts.image) : null;
  const method = image ? 'sendPhoto' : 'sendMessage';
  const limit = image ? CAPTION_LIMIT : MESSAGE_LIMIT;
  let bullets = pickBullets(entry, { max: opts.maxBullets || 5 });
  let burn = opts.burns ? loadBurnLine(opts.burnsFile || path.join(root, 'site/token/burns.json')) : null;
  const notes = releaseNotesPath(root, version);
  const render = () => [
    `<b>Leeway ${escapeHtml(version)} is out</b>`,
    ...(entry.title ? [escapeHtml(entry.title)] : []),
    '',
    ...bullets.map((b) => `• ${escapeHtml(b)}`),
    ...(bullets.length ? [''] : []),
    'Install or update:',
    `<code>${escapeHtml(INSTALL)}</code>`,
    '',
    ...(burn ? [burn, ''] : []),
    ...(notes ? [`Release notes: <a href="${escapeHtml(`${REPO_BLOB}/${notes}`)}">${escapeHtml(`v${version}`)}</a>`] : []),
    `<a href="${escapeHtml(SITE)}">leeway.icu</a>`,
  ].join('\n');
  let text = render();
  while (tgLength(text) > limit && bullets.length > 1) { bullets = bullets.slice(0, -1); text = render(); }
  if (tgLength(text) > limit && burn) { burn = null; text = render(); }
  if (tgLength(text) > limit) throw new Error(`post is ${tgLength(text)} characters; ${method} allows ${limit}`);
  return { text, method, limit, image, bullets, entry, notes };
}

/* ---------- npm ---------- */

export async function npmLatest({ fetchImpl = globalThis.fetch, pkg = PACKAGE } = {}) {
  const r = await fetchImpl(`${REGISTRY}/-/package/${pkg}/dist-tags`, { headers: { accept: 'application/json' } });
  if (!r.ok) throw new Error(`npm registry answered HTTP ${r.status}`);
  const j = await r.json();
  if (!j || typeof j.latest !== 'string') throw new Error('npm registry answer has no latest dist-tag');
  return j.latest;
}

/** Poll until npm latest === version or the time runs out. Returns the last latest seen (or null on read errors). */
export async function waitForLatest({ version, fetchImpl, minutes = 0, intervalMs = 60_000, sleep = (ms) => new Promise((ok) => setTimeout(ok, ms)), now = Date.now, log = () => {} }) {
  const until = now() + minutes * 60_000;
  for (;;) {
    let latest = null;
    try { latest = await npmLatest({ fetchImpl }); } catch (e) { log(`npm check failed: ${e.message}`); }
    if (latest === version) return latest;
    if (now() + intervalMs > until) return latest;
    log(`npm latest is ${latest ?? 'unknown'}, waiting for ${version}…`);
    await sleep(intervalMs);
  }
}

/* ---------- announced versions ---------- */

export function readState(file = DEFAULT_STATE) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    return j && typeof j.announced === 'object' && j.announced ? j : { announced: {} };
  } catch (e) {
    if (e.code === 'ENOENT') return { announced: {} };
    throw new Error(`cannot read ${file}: ${e.message}`);
  }
}
export const isAnnounced = (state, version) => Object.prototype.hasOwnProperty.call(state.announced, version);
export function recordAnnounced(file, version, info) {
  const state = readState(file);
  state.announced[version] = info;
  const sorted = Object.fromEntries(Object.entries(state.announced).sort(([a], [b]) => a.localeCompare(b, 'en', { numeric: true })));
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ ...state, announced: sorted }, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

/* ---------- Telegram ---------- */

/** Send a photo with a caption or a text message. Returns the message id. Errors never carry the token. */
export async function sendTelegram({ token, chat, text, image, parseMode = 'HTML', fetchImpl = globalThis.fetch }) {
  if (!token) throw new Error('no bot token: set TELEGRAM_BOT_TOKEN (or BT) in the environment');
  const method = image ? 'sendPhoto' : 'sendMessage';
  let init;
  if (image) {
    const form = new FormData();
    form.append('chat_id', chat);
    form.append('caption', text);
    if (parseMode) form.append('parse_mode', parseMode);
    form.append('photo', new Blob([fs.readFileSync(image.path)], { type: image.type }), path.basename(image.path));
    init = { method: 'POST', body: form };
  } else {
    init = { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat_id: chat, text, ...(parseMode && { parse_mode: parseMode }), link_preview_options: { is_disabled: true } }) };
  }
  let res, body;
  try {
    res = await fetchImpl(`${TELEGRAM_API}/bot${token}/${method}`, init);
    body = await res.json().catch(() => ({}));
  } catch (e) {
    throw new Error(redact(`Telegram ${method} failed: ${e.message}${e.cause ? ` (${e.cause.message || e.cause})` : ''}`, token));
  }
  if (!res.ok || !body || !body.ok) throw new Error(redact(`Telegram refused ${method}: HTTP ${res.status} ${String(body && body.description || '').slice(0, 200)}`, token));
  return body.result && body.result.message_id;
}

/* ---------- CLI ---------- */

const USAGE = `Usage:
  node community/announce/announce.mjs <version> [--image file] [--burns] [--chat @channel] [--wait minutes] [--send]
  node community/announce/announce.mjs post <image|-> <caption-file> [--html] [--chat @channel] [--send]
Dry run by default: prints the exact post and sends nothing. --send posts with the bot.
Token from env TELEGRAM_BOT_TOKEN (or BT); chat from --chat, env TELEGRAM_CHAT, default ${DEFAULT_CHAT}.`;

/**
 * Runs the CLI. io: { env, fetchImpl, out(line), err(line), sleep, now, root, stateFile, intervalMs }.
 * Returns an exit code (EXIT). Everything printed goes through redact().
 */
export async function main(argv, io = {}) {
  const env = io.env || process.env;
  const token = resolveToken(env);
  const out = (s) => (io.out || ((x) => process.stdout.write(x + '\n')))(redact(s, token));
  const err = (s) => (io.err || ((x) => process.stderr.write(x + '\n')))(redact(s, token));
  try {
    return await run(argv, { ...io, env, token, out, err });
  } catch (e) {
    err(`error: ${e && e.message ? e.message : e}`);
    return EXIT.ERROR;
  }
}

async function run(argv, io) {
  const { env, token, out, err } = io;
  const fetchImpl = io.fetchImpl || globalThis.fetch;
  const root = io.root || ROOT;
  const { values: o, positionals: pos } = parseArgs({
    args: argv, allowPositionals: true, strict: true,
    options: {
      send: { type: 'boolean', default: false }, image: { type: 'string' }, burns: { type: 'boolean', default: false },
      chat: { type: 'string' }, wait: { type: 'string', default: '0' }, html: { type: 'boolean', default: false },
      'no-record': { type: 'boolean', default: false }, help: { type: 'boolean', short: 'h', default: false },
    },
  });
  if (o.help || !pos.length) { out(USAGE); return o.help ? EXIT.OK : EXIT.ERROR; }
  const chat = o.chat || resolveChat(env);
  if (!/^(@[A-Za-z][A-Za-z0-9_]{3,}|-?\d{5,})$/.test(chat)) throw new Error(`not a Telegram chat: ${chat}`);
  if (o.send && !token) throw new Error('no bot token: set TELEGRAM_BOT_TOKEN (or BT) in the environment; nothing was sent');

  if (pos[0] === 'post') return post(pos.slice(1), o, { ...io, chat, fetchImpl });

  const version = pos[0].replace(/^v/, '');
  if (pos.length > 1) throw new Error(`unexpected argument: ${pos[1]}`);
  if (!VERSION_RE.test(version)) throw new Error(`not a version: ${pos[0]}`);
  const wait = Number(o.wait);
  if (!Number.isFinite(wait) || wait < 0 || wait > 120) throw new Error('--wait takes minutes between 0 and 120');
  const stateFile = io.stateFile || env.LEEWAY_ANNOUNCE_STATE || DEFAULT_STATE;

  const p = buildPost({ root, version, image: o.image || null, burns: o.burns });
  const already = isAnnounced(readState(stateFile), version);
  const latest = await waitForLatest({ version, fetchImpl, minutes: o.send ? wait : 0, intervalMs: io.intervalMs ?? 60_000, sleep: io.sleep, now: io.now, log: err });
  const npmLine = latest === version ? `npm latest: ${latest} (matches)` : `npm latest: ${latest ?? 'unknown (registry not reachable)'} (does NOT match ${version})`;

  if (!o.send) {
    out(`DRY RUN, nothing sent. ${p.method} to ${chat}, ${tgLength(p.text)}/${p.limit} characters, parse_mode HTML${p.image ? `, image ${p.image.path}` : ''}`);
    out(npmLine);
    if (already) out(`note: ${version} is already in ${path.basename(stateFile)}; --send would refuse`);
    if (latest !== version) out(`note: --send would refuse until npm latest is ${version}`);
    out('----- post -----');
    out(p.text);
    out('----- end -----');
    return EXIT.OK;
  }
  if (already) { err(`refused: ${version} was already announced (${path.basename(stateFile)}); nothing sent`); return EXIT.ALREADY; }
  if (latest !== version) { err(`refused: ${npmLine}; never announcing a version npm does not serve as latest. Nothing sent`); return EXIT.NOT_LATEST; }
  const id = await sendTelegram({ token, chat, text: p.text, image: p.image, fetchImpl });
  out(`posted ${version} to ${chat}: message ${id}`);
  if (!o['no-record']) {
    recordAnnounced(stateFile, version, { at: new Date(io.now ? io.now() : Date.now()).toISOString(), chat, message_id: id ?? null });
    out(`recorded ${version} in ${path.relative(root, stateFile) || stateFile}`);
  }
  return EXIT.OK;
}

async function post(args, o, io) {
  const { out, token, chat, fetchImpl } = io;
  if (args.length !== 2) throw new Error('post takes <image|-> <caption-file>');
  const [img, captionFile] = args;
  const image = img === '-' ? null : checkImage(img);
  let text;
  try { text = fs.readFileSync(captionFile, 'utf8').replace(/^﻿/, '').replace(/\r\n/g, '\n').trim(); } catch { throw new Error(`caption file not found: ${captionFile}`); }
  if (!text) throw new Error('caption file is empty');
  const method = image ? 'sendPhoto' : 'sendMessage';
  const limit = image ? CAPTION_LIMIT : MESSAGE_LIMIT;
  if (tgLength(text) > limit) throw new Error(`caption is ${tgLength(text)} characters; ${method} allows ${limit}`);
  const parseMode = o.html ? 'HTML' : '';
  if (!o.send) {
    out(`DRY RUN, nothing sent. ${method} to ${chat}, ${tgLength(text)}/${limit} characters, ${parseMode ? 'parse_mode HTML' : 'plain text'}${image ? `, image ${image.path}` : ''}`);
    out('----- post -----');
    out(text);
    out('----- end -----');
    return EXIT.OK;
  }
  const id = await sendTelegram({ token, chat, text, image, parseMode, fetchImpl });
  out(`posted to ${chat}: message ${id}`);
  return EXIT.OK;
}
