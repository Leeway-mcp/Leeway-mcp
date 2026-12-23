// `leeway-mcp scan --suggest`: the config change that puts Leeway in front of the servers the scan found can move
// money, printed as a unified diff for the owner to review. It never writes a file: the caller prints the text.
//
// For each config file it can edit as text (the mcpServers JSON of Claude Desktop, Cursor, Windsurf, Cline, Copilot,
// Devin and a project .mcp.json; VS Code's mcp.json; Codex's config.toml) the diff adds a Leeway entry with the readonly
// or payments profile and removes the enabled servers that can move money (a key or a known payment server). Other
// files (~/.claude.json, Zed, VS Code settings.json, a managed file) get the steps as comments instead.
//
// No secret is printed. A server whose entry holds a plain-text secret is never part of the diff (not removed, not
// shown as context): the owner removes it by hand. Every line the diff would show is checked once more (the secrets the
// scan found, the line-by-line secret detector, any 64-hex run, control and bidi characters, a CI command marker); a
// hunk that would need such a line is not printed. Each changed file is parsed again in memory and must keep every
// other server and setting exactly, or its diff is not printed either.
import path from 'node:path';
import { parseJsonc, parseTomlLite, normalizeServers, analyzeServer, scanLine, makeRedactor } from './scan-core.js';
import { DOCS } from './scan-analyze.js';

export const SUGGEST_PROFILES = ['readonly', 'payments'];
const LIMITS = [['LEEWAY_DAILY_LIMIT_USD', '50'], ['LEEWAY_PER_TX_LIMIT_USD', '25']];
/** The env of the suggested entry: readonly is the README's one-click entry; payments can sign within the same limits. */
export function leewayEnv(profile) {
  return profile === 'payments'
    ? [['LEEWAY_PROFILE', 'payments'], ...LIMITS]
    : [['LEEWAY_PROFILE', 'readonly'], ['LEEWAY_EXECUTION', 'off'], ...LIMITS];
}
/** The config kinds the diff edits (scan-core.js clientLocations kinds). */
export const DIFF_KINDS = new Set(['mcpServers', 'vscode-servers', 'codex']);
const CONTAINER = { mcpServers: 'mcpServers', 'vscode-servers': 'servers' };
const CONTEXT = 3;
const SAFE_NAME = /^[A-Za-z0-9_.-]{1,64}$/;
// a line the output cannot show as it is: a control or bidi character (a tab and a CRLF line end are fine), or the
// runner's legacy command marker
const UNSHOWABLE = /[\x00-\x08\x0b-\x0c\x0e-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069\u0085\u2028\u2029]|##\[|\r(?!$)/;
const show = (x) => String(x).replace(/[\x00-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069\u0085\u2028\u2029]/g, '?');
const q = (name) => `"${show(name).slice(0, 80)}"`;

/* ------------------------------------------------------------------ JSONC positions */
// The members of the top-level object and of one object inside it, with offsets. Mirrors scan-core.js parseJsonc (which
// keeps no offsets); anything it cannot follow throws, and the file gets no diff.
function jsonMembers(s, containerKey) {
  let i = 0;
  const bad = () => { throw new Error('unexpected text'); };
  const ws = () => {
    for (;;) {
      const c = s[i];
      if (c === ' ' || c === '\t' || c === '\n' || c === '\r' || (i === 0 && c === '﻿')) i++;
      else if (c === '/' && s[i + 1] === '/') { while (i < s.length && s[i] !== '\n') i++; }
      else if (c === '/' && s[i + 1] === '*') { const e = s.indexOf('*/', i + 2); if (e < 0) bad(); i = e + 2; }
      else return;
    }
  };
  const str = () => {
    const start = i++;
    for (;;) {
      if (i >= s.length) bad();
      const c = s[i++];
      if (c === '"') return s.slice(start, i);
      if (c === '\\') i++;
      else if (c === '\n') bad();
    }
  };
  const value = (depth) => {
    if (depth > 200) bad();
    ws();
    const c = s[i];
    if (c === '{') return object(depth);
    if (c === '[') {
      i++;
      for (;;) {
        ws();
        if (s[i] === ']') { i++; return null; }
        value(depth + 1); ws();
        if (s[i] === ',') { i++; continue; }
        if (s[i] === ']') { i++; return null; }
        bad();
      }
    }
    if (c === '"') { str(); return null; }
    const m = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(s.slice(i, i + 64));
    if (!m) bad();
    i += m[0].length;
    return null;
  };
  const object = (depth) => {
    const open = i++;
    const members = [];
    for (;;) {
      ws();
      if (s[i] === '}') { i++; return { open, close: i - 1, members }; }
      if (s[i] !== '"') bad();
      const keyStart = i;
      const key = JSON.parse(str());
      ws(); if (s[i] !== ':') bad(); i++; ws();
      const valueStart = i;
      const inner = value(depth + 1);
      const valueEnd = i;
      ws();
      let comma = null;
      if (s[i] === ',') { comma = i; i++; }
      members.push({ key, keyStart, valueStart, valueEnd, comma, inner });
      if (comma === null) { ws(); if (s[i] !== '}') bad(); }
    }
  };
  ws();
  if (s[i] !== '{') bad();
  const top = object(0);
  ws();
  if (i < s.length) bad();
  const hits = top.members.filter((m) => m.key === containerKey);
  if (hits.length !== 1 || !hits[0].inner) throw new Error(`no single "${containerKey}" object`);
  const box = hits[0].inner;
  const names = box.members.map((m) => m.key);
  if (new Set(names).size !== names.length) throw new Error('a server name is given twice');
  return { holder: hits[0], box };
}

/* ------------------------------------------------------------------ text lines */
function splitLines(text) {
  const lines = text.split('\n');
  const eolAtEnd = lines[lines.length - 1] === '';
  if (eolAtEnd) lines.pop();
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1);
  const lineIdx = (pos) => { let lo = 0, hi = starts.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= pos) lo = mid; else hi = mid - 1; } return lo; };
  return { lines, eolAtEnd, starts, lineIdx };
}

// the lines a JSON member takes, if it has them to itself: the key starts its line and only a comma follows the value
function memberSpan(text, L, m) {
  const first = L.lineIdx(m.keyStart);
  const last = L.lineIdx(m.valueEnd - 1);
  const lead = text.slice(L.starts[first], m.keyStart);
  const rest = L.lines[last].replace(/\r$/, '').slice(m.valueEnd - L.starts[last]);
  const own = /^[ \t]*$/.test(lead) && /^[ \t]*,?[ \t]*$/.test(rest) && (m.comma === null ? !rest.includes(',') : L.lineIdx(m.comma) === last);
  return { first, last, own, indent: lead };
}

/* ------------------------------------------------------------------ TOML positions */
const TOML_KEY = String.raw`(?:"[^"\\\r\n]*"|'[^'\r\n]*'|[A-Za-z0-9_-]+)`;
const HEADER_RE = new RegExp(String.raw`^[ \t]*\[\[?[ \t]*(${TOML_KEY}(?:[ \t]*\.[ \t]*${TOML_KEY})*)[ \t]*\]\]?[ \t]*(?:#.*)?\r?$`);
const tomlParts = (dotted) => dotted.match(new RegExp(TOML_KEY, 'g')).map((p) => (/^["']/.test(p) ? p.slice(1, -1) : p));

// [mcp_servers.<name>] and its sub-tables, each from its header to the line before the next header
function tomlBlocks(L) {
  const headers = [];
  L.lines.forEach((line, n) => { const m = HEADER_RE.exec(line); if (m) headers.push({ n, parts: tomlParts(m[1]) }); else if (/^[ \t]*\[/.test(line) && !/^[ \t]*\[[ \t]*\]/.test(line)) headers.push({ n, parts: null }); });
  const blocks = new Map();
  headers.forEach((h, k) => {
    if (!h.parts || h.parts[0] !== 'mcp_servers' || h.parts.length < 2) return;
    const end = k + 1 < headers.length ? headers[k + 1].n - 1 : L.lines.length - 1;
    const name = h.parts[1];
    if (!blocks.has(name)) blocks.set(name, []);
    blocks.get(name).push({ first: h.n, last: end });
  });
  return blocks;
}

/* ------------------------------------------------------------------ one file */
const entryLines = (kind, name, profile, ind, u, eol, comma) => {
  const env = leewayEnv(profile);
  if (kind === 'codex') {
    return [
      `[mcp_servers.${name}]`,
      'command = "npx"',
      'args = ["-y", "leeway-mcp"]',
      `env = { ${env.map(([k, v]) => `${k} = "${v}"`).join(', ')} }`,
      '',
    ].map((l) => l + eol);
  }
  return [
    `${ind}"${name}": {`,
    ...(kind === 'vscode-servers' ? [`${ind}${u}"type": "stdio",`] : []),
    `${ind}${u}"command": "npx",`,
    `${ind}${u}"args": ["-y", "leeway-mcp"],`,
    `${ind}${u}"env": {`,
    ...env.map(([k, v], n) => `${ind}${u}${u}"${k}": "${v}"${n < env.length - 1 ? ',' : ''}`),
    `${ind}${u}}`,
    `${ind}}${comma ? ',' : ''}`,
  ].map((l) => l + eol);
};

const parseKind = (kind, text) => (kind === 'codex' ? parseTomlLite(text) : parseJsonc(text));
const containerOf = (kind, data) => (kind === 'codex' ? data?.mcp_servers : data?.[CONTAINER[kind]]);
const stable = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((key) => [key, x[key]])) : x));

/**
 * The change for one config file.
 * @returns {{diff: string|null, adds: string|null, removes: string[], notes: string[]}}
 */
export function suggestFile({ file, text, servers, findings, secrets, profile, leewayInClient, rel = path.basename(file.path) }) {
  const notes = [];
  const R = makeRedactor(secrets);
  const L = splitLines(text);
  const kind = file.kind;
  const money = servers.filter((v) => v.money && !v.disabled && v.leeway?.match !== 'package');
  for (const v of money.filter((x) => x.money.level === 'heuristic')) notes.push(`Server ${q(v.name)} (line ${v.line}) may move money (its name suggests it): check its tools, and remove it if it can pay.`);
  const movers = money.filter((v) => v.money.level !== 'heuristic');
  for (const v of movers.filter((x) => x.plaintextSecrets.length)) notes.push(`Remove server ${q(v.name)} (line ${v.line}) by hand: its entry holds a plain-text secret, which this output never prints. Treat the secret as leaked (move the funds of a key to a new wallet, rotate an API key).`);
  const wanted = movers.filter((v) => !v.plaintextSecrets.length);
  const addLeeway = !leewayInClient && movers.length > 0;
  const none = { diff: null, adds: null, removes: [], notes };
  if (!wanted.length && !addLeeway) return none;
  const fail = (why) => {
    const steps = [addLeeway ? 'add Leeway to it by hand (the entry in the README, "Any other MCP client")' : null, wanted.length ? `remove ${wanted.map((v) => `${q(v.name)} (line ${v.line})`).join(', ')} by hand` : null].filter(Boolean).join(' and ');
    notes.unshift(`No diff for this file (${why}): ${steps}.`);
    return none;
  };

  // lines never shown: what the scan found as a secret, the entry of a server that holds one (all but a line that is
  // only its name and an opening brace, or only a closing brace), anything the line detector or the redactor would
  // change, and anything a terminal could not show as it is
  const unsafe = new Set();
  for (const f of findings) if (f.kind === 'plaintext-secret' && f.file === file.path && f.line) unsafe.add(f.line - 1);
  let prev = '';
  L.lines.forEach((line, n) => {
    if (UNSHOWABLE.test(line) || R(line) !== line || scanLine(line, { prev }).length) unsafe.add(n);
    prev = line.slice(-2000);
  });

  let data;
  try { data = parseKind(kind, text); } catch { return fail('it did not parse'); }
  const before = containerOf(kind, data);
  if (!before || typeof before !== 'object') return fail('its servers are not in the usual place');
  const names = Object.keys(before);
  const leewayName = ['leeway', 'leeway-mcp'].find((n) => !names.includes(n));
  if (addLeeway && !leewayName) return fail('it already has servers named "leeway" and "leeway-mcp"');

  // where each server is, in file order
  const spans = new Map();
  let order, ind = '  ', u = '  ';
  if (kind === 'codex') {
    const blocks = tomlBlocks(L);
    if (!blocks.size) return fail('no [mcp_servers.<name>] table in it');
    for (const [name, list] of blocks) {
      const sorted = [...list].sort((a, b) => a.first - b.first);
      const contiguous = sorted.every((b, k) => k === 0 || b.first === sorted[k - 1].last + 1);
      spans.set(name, contiguous ? { first: sorted[0].first, last: sorted[sorted.length - 1].last, own: true } : { own: false });
    }
    order = [...spans.keys()].filter((n) => spans.get(n).own).sort((a, b) => spans.get(a).first - spans.get(b).first);
  } else {
    let pos;
    try { pos = jsonMembers(text, CONTAINER[kind]); } catch (e) { return fail(show(e.message).slice(0, 80)); }
    if (!pos.box.members.length) return fail('its server list is empty');
    for (const m of pos.box.members) spans.set(m.key, { ...memberSpan(text, L, m), m });
    order = pos.box.members.map((m) => m.key);
    const firstOwn = [...spans.values()].find((x) => x.own);
    if (firstOwn) {
      ind = firstOwn.indent;
      const holderIndent = text.slice(L.starts[L.lineIdx(pos.holder.keyStart)], pos.holder.keyStart);
      if (/^[ \t]*$/.test(holderIndent) && ind.startsWith(holderIndent) && ind.length > holderIndent.length) u = ind.slice(holderIndent.length);
    }
  }
  const OPENING = kind === 'codex' ? HEADER_RE : /^[ \t]*"(?:[^"\\]|\\.)*"[ \t]*:[ \t]*\{[ \t]*\r?$/;
  const CLOSING = kind === 'codex' ? /^[ \t]*\r?$/ : /^[ \t]*\}[ \t]*,?[ \t]*\r?$/;
  for (const v of servers.filter((x) => x.plaintextSecrets.length)) {
    const sp = spans.get(v.name);
    if (!sp || !sp.own) return fail(`the entry of ${q(v.name)} holds a secret and could not be located line by line`);
    for (let n = sp.first; n <= sp.last; n++) {
      const edge = (n === sp.first && OPENING.test(L.lines[n])) || (n === sp.last && n !== sp.first && CLOSING.test(L.lines[n]));
      if (!edge) unsafe.add(n);
    }
  }
  const removes = [];
  const removals = [];
  for (const v of wanted) {
    const sp = spans.get(v.name);
    let clean = Boolean(sp && sp.own);
    if (clean) for (let n = sp.first; n <= sp.last; n++) if (unsafe.has(n)) clean = false;
    if (!clean) { notes.push(`Remove server ${q(v.name)} (line ${v.line}) by hand: its lines cannot be shown here.`); continue; }
    removes.push(v.name);
    removals.push({ at: sp.first, del: sp.last - sp.first + 1, add: [] });
  }
  if (!removes.length && !addLeeway) return none;
  const kept = names.filter((n) => !removes.includes(n));

  // where Leeway goes: before one of the servers, or after the last one; the first place whose change can be shown
  const places = addLeeway ? [...order.keys(), order.length] : [null];
  let firstError = null;
  for (const k of places) {
    const r = attempt(k);
    if (r.diff) return { diff: r.diff, adds: addLeeway ? leewayName : null, removes, notes };
    firstError ??= r.error;
  }
  return fail(firstError);

  function attempt(k) {
    const edits = removals.map((e) => ({ ...e }));
    const lineOfKey = (key) => spans.get(key);
    if (kind === 'codex') {
      if (k !== null) {
        const at = k < order.length ? lineOfKey(order[k]).first : lineOfKey(order[order.length - 1]).last + 1;
        if (at === L.lines.length && !L.eolAtEnd) return { error: 'the file does not end with a line break' };
        const eol = /\r$/.test(L.lines[Math.min(at, L.lines.length - 1)] ?? '') ? '\r' : '';
        const lead = at > 0 && !/^[ \t]*\r?$/.test(L.lines[at - 1]) ? [eol] : [];
        edits.push({ at, del: 0, add: [...lead, ...entryLines(kind, leewayName, profile, ind, u, eol, false)] });
      }
    } else {
      // the new order of the entries, and the commas it needs (strict JSON: none after the last one)
      const seq = [...order.slice(0, k ?? order.length), ...(k !== null ? [leewayName] : []), ...order.slice(k ?? order.length)].filter((n) => !removes.includes(n));
      const lastNew = seq[seq.length - 1];
      for (const [n, key] of seq.entries()) {
        if (key === leewayName && k !== null) continue;
        const sp = spans.get(key);
        const needs = n < seq.length - 1;
        if (needs === (sp.m.comma !== null)) continue;
        if (!sp.own || unsafe.has(sp.last)) return { error: 'a comma would change on a line that cannot be shown' };
        const line = L.lines[sp.last];
        const at = needs ? sp.m.valueEnd - L.starts[sp.last] : sp.m.comma - L.starts[sp.last];
        edits.push({ at: sp.last, del: 1, add: [needs ? `${line.slice(0, at)},${line.slice(at)}` : line.slice(0, at) + line.slice(at + 1)] });
      }
      if (k !== null) {
        const anchor = k < order.length ? spans.get(order[k]) : spans.get(order[order.length - 1]);
        if (!anchor.own) return { error: 'its servers are not one per line' };
        const at = k < order.length ? anchor.first : anchor.last + 1;
        const eol = /\r$/.test(L.lines[k < order.length ? at : anchor.last] ?? '') ? '\r' : '';
        edits.push({ at, del: 0, add: entryLines(kind, leewayName, profile, ind, u, eol, lastNew !== leewayName) });
      }
    }

    // merge edits that touch, in line order (an insertion first at its line)
    edits.sort((a, b) => a.at - b.at || a.del - b.del);
    const merged = [];
    for (const e of edits) {
      const last = merged[merged.length - 1];
      if (last && e.at < last.at + last.del) return { error: 'two changes overlap' };
      if (last && e.at === last.at + last.del) { last.del += e.del; last.add = last.add.concat(e.add); } else merged.push({ ...e });
    }
    if (merged.some((e) => e.del && e.at + e.del === L.lines.length && !L.eolAtEnd)) return { error: 'the last line of the file would change' };
    const after = [];
    let cur = 0;
    for (const e of merged) { after.push(...L.lines.slice(cur, e.at), ...e.add); cur = e.at + e.del; }
    after.push(...L.lines.slice(cur));
    const newText = after.join('\n') + (L.eolAtEnd ? '\n' : '');

    // the result must parse, keep every other server and setting exactly, and run Leeway with the chosen profile
    try {
      const nd = parseKind(kind, newText);
      let strict = true;
      try { JSON.parse(text.replace(/^﻿/, '')); } catch { strict = false; }
      if (kind !== 'codex' && strict) JSON.parse(newText.replace(/^﻿/, ''));
      const box = containerOf(kind, nd);
      const want = [...(k !== null ? [leewayName] : []), ...kept].sort();
      if (stable(Object.keys(box).sort()) !== stable(want)) throw new Error('the servers differ');
      for (const n of kept) if (stable(box[n]) !== stable(before[n])) throw new Error('a server changed');
      const rest = (d) => { const o = { ...d }; delete o[kind === 'codex' ? 'mcp_servers' : CONTAINER[kind]]; return stable(o); };
      if (rest(nd) !== rest(data)) throw new Error('a setting changed');
      if (k !== null) {
        const a = analyzeServer(normalizeServers(kind, nd).find((x) => x.name === leewayName));
        if (a.leeway?.match !== 'package' || a.leeway.profile !== profile || a.money || a.secrets.length) throw new Error('the Leeway entry did not check out');
      }
    } catch (e) { return { error: `the changed file did not check out: ${show(e.message).slice(0, 80)}` }; }

    // hunks: up to 3 lines of context, never an unsafe line, as many before as after unless the file starts or ends
    const hunks = [];
    for (const e of merged) {
      let lead = 0; while (lead < CONTEXT && e.at - lead - 1 >= 0 && !unsafe.has(e.at - lead - 1)) lead++;
      let trail = 0; while (trail < CONTEXT && e.at + e.del + trail < L.lines.length && !unsafe.has(e.at + e.del + trail)) trail++;
      const atStart = e.at - lead === 0, atEnd = e.at + e.del + trail === L.lines.length;
      const ctx = Math.min(atStart ? CONTEXT : lead, atEnd ? CONTEXT : trail);
      lead = Math.min(ctx, lead); trail = Math.min(ctx, trail);
      if (lead + trail === 0 || (!atStart && lead === 0) || (!atEnd && trail === 0)) return { error: 'no line around a change can be shown' };
      const h = { start: e.at - lead, end: e.at + e.del + trail, edits: [e] };
      const last = hunks[hunks.length - 1];
      if (last && h.start <= last.end) { last.end = Math.max(last.end, h.end); last.edits.push(e); } else hunks.push(h);
    }
    // git-style headers relative to the folder the caller names in its "apply in" line (git apply strips a/ and b/)
    const out = [`--- a/${show(rel)}`, `+++ b/${show(rel)}`];
    const mark = (n) => (n === L.lines.length - 1 && !L.eolAtEnd ? ['\\ No newline at end of file'] : []);
    let delta = 0;
    for (const h of hunks) {
      const body = [];
      let oldN = 0, newN = 0, n = h.start;
      const todo = [...h.edits];
      while (n < h.end || (todo.length && todo[0].at === n)) {
        if (todo.length && todo[0].at === n) {
          const e = todo.shift();
          for (let x = e.at; x < e.at + e.del; x++) { body.push(`-${L.lines[x]}`, ...mark(x)); oldN++; }
          for (const l of e.add) { body.push(`+${l}`); newN++; }
          n = e.at + e.del;
          continue;
        }
        if (unsafe.has(n)) return { error: 'a line around a change cannot be shown' };
        body.push(` ${L.lines[n]}`, ...mark(n)); oldN++; newN++; n++;
      }
      out.push(`@@ -${h.start + 1},${oldN} +${h.start + 1 + delta},${newN} @@`, ...body);
      delta += newN - oldN;
    }
    const diff = out.join('\n');
    // the last check: nothing in it is a secret the scan found or looks like one, and every line can be shown
    if (R(diff) !== diff || diff.split('\n').some((l) => UNSHOWABLE.test(l.replace(/\r$/, '')) || scanLine(l.slice(1)).length)) return { error: 'a line of it looks like a secret' };
    return { diff };
  }
}

/* ------------------------------------------------------------------ the whole suggestion */
/**
 * Where a diff is applied: the project folder for a file inside it, else the home folder, else the file's own folder;
 * `rel` is the file's path from there, with forward slashes (the a/ and b/ headers).
 * @returns {{dir: string, rel: string}}
 */
export function diffBase(report, p) {
  for (const d of [report.project, report.home]) {
    if (!d) continue;
    const r = path.relative(d, p);
    if (r && r !== '..' && !r.startsWith(`..${path.sep}`) && !path.isAbsolute(r)) return { dir: d, rel: r.split(path.sep).join('/') };
  }
  return { dir: path.dirname(p), rel: path.basename(p) };
}

/**
 * The text `scan --suggest` prints. Every line that is not part of a diff starts with "#".
 * @param {object} report runScan's report, run with keepText (report._texts: path -> text)
 * @param {{profile?: 'readonly'|'payments', upstreams?: {name: string, preset: string|null}[], upstreamsNotChecked?: string[]}} o
 *   upstreams: the gateway's upstreams (upstreams.json, read without checking signatures: names and presets only);
 *   upstreamsNotChecked: upstreams files a config names on a network path (never opened)
 */
export function renderSuggest(report, { profile = 'readonly', upstreams = [], upstreamsNotChecked = [] } = {}) {
  const secrets = [...(report._secrets ?? [])];
  const R = makeRedactor(secrets);
  const texts = report._texts ?? new Map();
  const out = [];
  out.push(`# Leeway scan --suggest · offline, read-only · ${report.generatedAt.slice(0, 10)} · nothing was written`);
  out.push(`# Home ${show(report.home)}${report.project ? ` · project ${show(report.project)}` : ''}`);
  out.push(profile === 'payments'
    ? '# Leeway entry: profile payments (pay x402 APIs, no swaps or arbitrary sends), $25 per payment and $50 a day. Before it can sign, run `npx -y leeway-mcp owner-key init` in your own terminal and pin the printed key as LEEWAY_OWNER_PUBKEY in the entry\'s env, then `npx -y leeway-mcp init-wallet`.'
    : '# Leeway entry: profile readonly (checks only: nothing can sign, LEEWAY_EXECUTION=off), $50 a day and $25 per payment ready for when signing is turned on. --profile payments suggests an entry that can pay x402 APIs.');
  // an upstreams file a gateway entry names on a network path: never opened (it would connect to that host)
  for (const f of upstreamsNotChecked.slice(0, 8)) out.push(`# Gateway upstreams file ${show(f)}: not checked (network path)`);
  const leewayClients = new Set(report.servers.filter((v) => v.leeway?.match === 'package' && !v.disabled).map((v) => v.client));
  const byFile = new Map();
  for (const v of report.servers) { if (!byFile.has(v.file)) byFile.set(v.file, []); byFile.get(v.file).push(v); }
  const added = new Set();
  let shown = 0, bypass = 0;
  // clients that run Leeway's MCP spend firewall (`leeway-mcp gateway`)
  const gatewayClients = new Set(report.servers.filter((v) => v.gateway && !v.disabled).map((v) => v.client));
  for (const file of report.files) {
    const servers = byFile.get(file.path) ?? [];
    const movers = servers.filter((v) => v.money && !v.disabled && v.leeway?.match !== 'package');
    if (!movers.length) continue;
    shown++;
    const head = `# ${show(file.client)} · ${show(file.path)}`;
    const section = [''];
    const leewayInClient = leewayClients.has(file.client) || added.has(file.client);
    if (file.scope === 'managed') {
      section.push(head, `# Managed by your administrator: ask them to put Leeway in front of ${movers.map((v) => q(v.name)).join(', ')}.`);
    } else if (DIFF_KINDS.has(file.kind) && texts.has(file.path)) {
      const base = diffBase(report, file.path);
      const r = suggestFile({ file, text: texts.get(file.path), servers, findings: report.findings, secrets, profile, leewayInClient, rel: base.rel });
      const what = [r.adds ? `adds Leeway ("${r.adds}", profile ${profile})` : null, r.removes.length ? `removes ${r.removes.map(q).join(', ')}` : null].filter(Boolean).join(' and ');
      section.push(`${head}${what ? `: ${what}` : ''}`);
      for (const n of r.notes) section.push(`# ${n}`);
      if (r.diff) section.push(`# apply in ${show(base.dir)}: git apply <file>`, r.diff);
      if (r.adds) added.add(file.client);
    } else if (file.kind === 'claude-json') {
      section.push(head);
      if (!leewayInClient) {
        section.push(`# Add Leeway: claude mcp add --scope user ${leewayEnv(profile).map(([k, v]) => `-e ${k}=${v}`).join(' ')} --transport stdio leeway -- npx -y leeway-mcp`);
        added.add(file.client);
      }
      for (const v of movers) {
        const local = /^local: /.test(v.scope ?? '') ? v.scope.slice(7) : null;
        if (v.plaintextSecrets.length) section.push(`# Remove server ${q(v.name)} (line ${v.line}): it holds a plain-text secret; treat it as leaked.`);
        if (!SAFE_NAME.test(v.name)) section.push(`# Remove server ${q(v.name)} (line ${v.line}) by hand.`);
        else if (v.money.level === 'heuristic') section.push(`# Server ${q(v.name)} (line ${v.line}) may move money (its name suggests it): check its tools, and remove it if it can pay.`);
        else section.push(`# Remove server ${q(v.name)}: ${local ? `in ${show(local)}, ` : ''}claude mcp remove --scope ${local ? 'local' : 'user'} ${v.name}`);
      }
    } else {
      section.push(head, `# Edit this file by hand: ${leewayInClient ? '' : 'add Leeway (the entry in the README, "Any other MCP client", in this client\'s format) and '}remove or check ${movers.map((v) => `${q(v.name)} (line ${v.line})`).join(', ')}.`);
      if (movers.some((v) => v.plaintextSecrets.length)) section.push('# A server here holds a plain-text secret: treat it as leaked.');
    }
    // a wallet or payment server a gateway preset knows: put it behind the gateway rather than lose its tools; with the
    // gateway already in this client, or the same server already one of its upstreams, a direct entry is a way around it
    for (const v of movers.filter((x) => x.preset)) {
      const up = upstreams.find((u) => u.preset === v.preset);
      if (gatewayClients.has(file.client) || up) {
        bypass++;
        section.push(`# BYPASS RISK: ${q(v.name)} (line ${v.line}) gives the agent direct access to the server of gateway preset ${v.preset}${up ? `, which is already behind the gateway as upstream ${q(up.name)}` : ', while this client also runs leeway-mcp gateway'}: calls made through it skip your limits, approvals and ledger. ${up ? 'Remove it from this client; the agent keeps the tools through the gateway.' : `Put it behind the gateway (npx -y leeway-mcp upstream presets apply ${v.preset}), then remove it from this client.`}`);
      } else section.push(`# ${q(v.name)} (line ${v.line}) is the server of gateway preset ${v.preset}. To keep its tools under your limits instead of removing them: npx -y leeway-mcp upstream presets apply ${v.preset}, add "npx -y leeway-mcp gateway" to this client, then remove ${q(v.name)}.`);
    }
    // a section that would print a secret is dropped whole (the diff checks itself; this is the last guard)
    const text = section.join('\n');
    out.push(R(text) === text ? text : `\n${head}\n# Not shown: a line of it looks like a secret. Change this file by hand.`);
  }
  if (bypass) out.splice(3, 0, `# BYPASS RISK: ${bypass} server(s) below give the agent direct access to a wallet or payment server that Leeway's gateway also fronts. A limit is only as good as the agent's other ways to pay.`);
  if (!shown) out.push('', '# Nothing to suggest: no config file has an enabled server that can move money without Leeway in front.');
  else {
    out.push('', '# Review each change before you make it, by hand or with git: save a diff as <file> and, in the folder its "apply in" line names (its paths are relative to that folder), run git apply --check <file>, then git apply <file>.');
    out.push(`# Then move the money to Leeway's wallet, delete the plain-text keys the scan found and move their funds, and run \`leeway-mcp scan\` again: ${DOCS}#put-leeway-in-front`);
  }
  return R(out.join('\n')) + '\n';
}
