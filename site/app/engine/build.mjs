#!/usr/bin/env node
// Builds site/app/engine/leeway-engine.js: leeway-mcp's own policy engine (server/src) as one browser module, with no
// dependency. Zero-dependency script:
//
//   node site/app/engine/build.mjs           write leeway-engine.js
//   node site/app/engine/build.mjs --check   exit 1 when leeway-engine.js is not what server/src builds to (CI)
//
// What it does to each server module (and nothing else):
//   - its `import ... from '...'` statements become `const ... = __req('...')`, hoisted to the top of the module (the
//     order ES modules evaluate them in); `import.meta.url` becomes the module's fixed file: URL;
//   - `export` is taken off its declarations, `export { ... }` lists go, and the module returns its exports.
// Every other byte is the server's. Each module runs in its own function scope inside createEngine(), which gives it
// `process`, `Buffer`, `Date`, timers and node:fs / os / path / crypto / url from runtime.js: an in-memory file system,
// a simulated clock and a seeded random source, one set per engine. Two modules are replaced by stubs (stubs/), because
// they only talk to the outside world: otel.js (OpenTelemetry export, off by default) and passkeys.js (WebAuthn
// passkeys, a preview that needs an owner key). The data files the modules read next to themselves (the Public Suffix
// List, the bundled screening lists) are put into the in-memory file system at the same paths.
//
// The header pins the leeway-mcp version and the SHA-256 of every source file; `--check` rebuilds and compares.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..', '..');
const SRC = path.join(ROOT, 'server', 'src');
const OUT = path.join(HERE, 'leeway-engine.js');
// the modules the games call; everything they import comes along
export const ENTRIES = ['policy.js', 'approvals.js', 'owner.js'];
export const STUBS = { 'otel.js': 'stubs/otel.js', 'passkeys.js': 'stubs/passkeys.js' };
export const BUILTINS = ['node:fs', 'node:os', 'node:path', 'node:crypto', 'node:url', 'node:string_decoder', 'node:worker_threads', 'viem'];
const VIRTUAL_ROOT = '/leeway/server/src/'; // where the modules "are" in the in-memory file system
const lf = (s) => s.replace(/\r\n/g, '\n'); // the same bytes on every checkout (core.autocrlf)
const sha = (s) => createHash('sha256').update(s).digest('hex');

/* ---------------- a small tokenizer: blanks out strings, comments, template text and regex literals ---------------- */
const KEYWORDS_BEFORE_EXPR = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await', 'export', 'import']);
/**
 * The source with the inside of every string, comment, template text (not its ${} code) and regex literal replaced by
 * spaces (newlines kept), so brackets, semicolons and statement starts can be read off it. Same length as `src`.
 */
export function maskSource(src) {
  const out = src.split('');
  const n = src.length;
  const blank = (a, b) => { for (let k = a; k < b; k++) if (out[k] !== '\n') out[k] = ' '; };
  const stack = []; // template nesting: { depth } for each ${ ... } being read as code
  let i = 0, prev = ''; // prev: the last significant token ('id:<word>', 'num', 'str', or the punctuator)
  const inTemplate = () => { // reads template text from i (just after ` or }), returns when it leaves to code or ends
    const s = i;
    while (i < n) {
      const c = src[i];
      if (c === '\\') { i += 2; continue; }
      if (c === '`') { blank(s, i); i++; prev = 'str'; return 'end'; }
      if (c === '$' && src[i + 1] === '{') { blank(s, i); out[i] = ' '; out[i + 1] = ' '; i += 2; stack.push({ depth: 0 }); prev = '{'; return 'expr'; }
      i++;
    }
    throw new Error('unterminated template literal');
  };
  while (i < n) {
    const c = src[i];
    if (c === '/' && src[i + 1] === '/') { const e = src.indexOf('\n', i); const end = e < 0 ? n : e; blank(i, end); i = end; continue; }
    if (c === '/' && src[i + 1] === '*') { const e = src.indexOf('*/', i + 2); if (e < 0) throw new Error('unterminated comment'); blank(i, e + 2); i = e + 2; continue; }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < n && src[j] !== c) { if (src[j] === '\\') j++; else if (src[j] === '\n') throw new Error(`line break in a string at ${i}`); j++; }
      blank(i + 1, j); i = j + 1; prev = 'str'; continue;
    }
    if (c === '`') { i++; inTemplate(); continue; }
    if (c === '}' && stack.length && stack[stack.length - 1].depth === 0) { stack.pop(); out[i] = ' '; i++; inTemplate(); continue; }
    if (c === '/') {
      const regexOk = !(prev === 'num' || prev === 'str' || prev === ')' || prev === ']' || prev === '}' || (prev.startsWith('id:') && !KEYWORDS_BEFORE_EXPR.has(prev.slice(3))));
      if (regexOk) {
        let j = i + 1, cls = false;
        while (j < n) {
          const d = src[j];
          if (d === '\\') { j += 2; continue; }
          if (d === '\n') throw new Error(`line break in a regex literal at ${i}`);
          if (cls) { if (d === ']') cls = false; } else if (d === '[') cls = true; else if (d === '/') break;
          j++;
        }
        blank(i + 1, j); j++;
        while (j < n && /[a-z]/i.test(src[j])) j++;
        i = j; prev = 'str'; continue;
      }
      i++; prev = '/'; continue;
    }
    if (/[A-Za-z_$]/.test(c)) { let j = i + 1; while (j < n && /[\w$]/.test(src[j])) j++; prev = `id:${src.slice(i, j)}`; i = j; continue; }
    if (/[0-9]/.test(c)) { let j = i + 1; while (j < n && /[\w.]/.test(src[j])) j++; prev = 'num'; i = j; continue; }
    if (c === '{' && stack.length) stack[stack.length - 1].depth++;
    if (c === '}' && stack.length) stack[stack.length - 1].depth--;
    if (!/\s/.test(c)) prev = c;
    i++;
  }
  if (stack.length) throw new Error('unterminated template expression');
  return out.join('');
}
/** Bracket depth before each character of the masked source. */
function depths(m) {
  const d = new Int32Array(m.length + 1);
  let k = 0;
  for (let i = 0; i < m.length; i++) { d[i] = k; const c = m[i]; if (c === '{' || c === '(' || c === '[') k++; else if (c === '}' || c === ')' || c === ']') k--; }
  d[m.length] = k;
  if (k !== 0) throw new Error(`unbalanced brackets (${k})`);
  return d;
}
/** The end (index after the `;`, or the line end) of the statement that starts at `at`. */
function statementEnd(m, d, at) {
  const base = d[at];
  for (let i = at; i < m.length; i++) {
    if (d[i] === base && m[i] === ';') return i + 1;
    if (d[i] === base && m[i] === '\n' && i > at) {
      // no semicolon: ASI at a line end when the next line does not continue the expression
      const rest = m.slice(i + 1).match(/^\s*(\S)/);
      if (!rest || !/[.,?:+\-*/%&|^=<>([`]/.test(rest[1])) return i;
    }
  }
  return m.length;
}
/** The names an `export const|let|var` declaration list binds (`decl` is the masked text after the keyword). */
function declaredNames(decl) {
  const names = [];
  let i = 0;
  const d = depths(decl + ')'.repeat(0));
  while (i < decl.length) {
    while (/\s/.test(decl[i])) i++;
    if (decl[i] === '{' || decl[i] === '[') {
      const open = decl[i], close = open === '{' ? '}' : ']';
      let j = i + 1, k = 1;
      while (k) { if (decl[j] === open) k++; else if (decl[j] === close) k--; j++; }
      for (let part of decl.slice(i + 1, j - 1).split(',')) {
        part = part.trim(); if (!part) continue;
        if (part.includes(':')) part = part.slice(part.indexOf(':') + 1);
        part = part.replace(/=.*$/s, '').replace(/^\.\.\./, '').trim();
        if (!/^[A-Za-z_$][\w$]*$/.test(part)) throw new Error(`cannot read the binding "${part}"`);
        names.push(part);
      }
      i = j;
    } else {
      const m = decl.slice(i).match(/^[A-Za-z_$][\w$]*/);
      if (!m) throw new Error(`cannot read a declaration at "${decl.slice(i, i + 40)}"`);
      names.push(m[0]); i += m[0].length;
    }
    // skip the initializer up to the next comma at this level
    const base = d[i];
    while (i < decl.length && !(d[i] === base && decl[i] === ',')) i++;
    i++;
  }
  return names;
}
const specList = (inner) => inner.split(',').map((s) => s.trim()).filter(Boolean).map((s) => { const m = s.match(/^([\w$]+)(?:\s+as\s+([\w$]+))?$/); if (!m) throw new Error(`cannot read "${s}"`); return { name: m[1], as: m[2] ?? m[1] }; });

/**
 * One module turned into a function body: { body, imports: [{ spec, names }], exports: [names] }. `id` is its path
 * under server/src ('policy.js', 'signers/keys.js').
 */
export function transformModule(src, id) {
  const m = maskSource(src);
  const d = depths(m);
  const edits = []; // [start, end, replacement]
  const hoisted = [], imports = [], exports = [];
  const resolveSpec = (spec) => {
    if (!spec.startsWith('.')) return spec;
    const r = path.posix.normalize(path.posix.join(path.posix.dirname(id), spec));
    if (r.startsWith('..')) throw new Error(`${id}: import ${spec} leaves server/src`);
    return r;
  };
  const re = /(^|\n)(import|export)\b/g;
  let x;
  while ((x = re.exec(m))) {
    const at = x.index + x[1].length;
    if (d[at] !== 0) continue;
    const end = statementEnd(m, d, at);
    const stmtM = m.slice(at, end), stmt = src.slice(at, end);
    const nl = stmt.replace(/[^\n]/g, ''); // keep the line count, so line numbers match the server file
    if (x[2] === 'import') {
      if (/^import\s*\(/.test(stmtM) || /^import\s*\.\s*meta/.test(stmtM)) continue;
      const mm = stmt.match(/^import\s+([\s\S]*?)\s*from\s*(['"])([^'"]+)\2\s*;?$/) ?? stmt.match(/^import\s*(['"])([^'"]+)\1\s*;?$/);
      if (!mm) throw new Error(`${id}: cannot read the import "${stmt.slice(0, 80)}"`);
      if (mm.length === 3) { const spec = resolveSpec(mm[2]); imports.push({ spec, names: [] }); hoisted.push(`__req(${JSON.stringify(spec)});`); edits.push([at, end, nl]); continue; }
      const what = mm[1].trim(), spec = resolveSpec(mm[3]);
      const parts = [];
      let rest = what;
      const def = rest.match(/^([\w$]+)\s*(,|$)/);
      if (def) { parts.push(`const ${def[1]} = __req(${JSON.stringify(spec)}).default;`); imports.push({ spec, names: ['default'] }); rest = rest.slice(def[0].length).trim(); }
      const star = rest.match(/^\*\s+as\s+([\w$]+)$/);
      if (star) { parts.push(`const ${star[1]} = __req(${JSON.stringify(spec)});`); imports.push({ spec, names: ['*'] }); rest = ''; }
      const named = rest.match(/^\{([\s\S]*)\}$/);
      if (named) { const l = specList(named[1]); parts.push(`const { ${l.map((s) => (s.name === s.as ? s.name : `${s.name}: ${s.as}`)).join(', ')} } = __req(${JSON.stringify(spec)});`); imports.push({ spec, names: l.map((s) => s.name) }); rest = ''; }
      if (rest) throw new Error(`${id}: cannot read the import list "${what}"`);
      hoisted.push(...parts);
      edits.push([at, end, nl]);
      continue;
    }
    // export
    let mm;
    if ((mm = stmtM.match(/^export\s+(async\s+)?function\s*\*?\s*([\w$]+)/))) { exports.push(mm[2]); edits.push([at, at + 'export'.length + (stmtM.slice(6).match(/^\s+/)[0].length), '']); continue; }
    if ((mm = stmtM.match(/^export\s+class\s+([\w$]+)/))) { exports.push(mm[1]); edits.push([at, at + 'export'.length + (stmtM.slice(6).match(/^\s+/)[0].length), '']); continue; }
    if ((mm = stmtM.match(/^export\s+(const|let|var)\s+/))) {
      exports.push(...declaredNames(m.slice(at + mm[0].length, end).replace(/;\s*$/, '')));
      edits.push([at, at + 'export'.length + (stmtM.slice(6).match(/^\s+/)[0].length), '']);
      continue;
    }
    if ((mm = stmt.match(/^export\s*\{([\s\S]*?)\}\s*from\s*(['"])([^'"]+)\2\s*;?$/))) {
      const spec = resolveSpec(mm[3]), l = specList(mm[1]);
      hoisted.push(`const { ${l.map((s) => `${s.name}: __re_${s.as}`).join(', ')} } = __req(${JSON.stringify(spec)});`);
      imports.push({ spec, names: l.map((s) => s.name) });
      for (const s of l) exports.push({ name: s.as, local: `__re_${s.as}` });
      edits.push([at, end, nl]);
      continue;
    }
    if ((mm = stmt.match(/^export\s*\{([\s\S]*?)\}\s*;?$/))) {
      for (const s of specList(mm[1])) exports.push(s.name === s.as ? s.name : { name: s.as, local: s.name });
      edits.push([at, end, nl]);
      continue;
    }
    throw new Error(`${id}: unsupported export "${stmt.slice(0, 80)}"`);
  }
  // import.meta.url: the module's fixed file: URL in the in-memory file system
  const metaRe = /\bimport\s*\.\s*meta\s*\.\s*url\b/g;
  while ((x = metaRe.exec(m))) edits.push([x.index, x.index + x[0].length, JSON.stringify(`file://${VIRTUAL_ROOT}${id}`)]);
  if (/\bimport\s*\(/.test(m.replace(metaRe, ''))) throw new Error(`${id}: dynamic import() is not supported`);
  if (/\bimport\s*\.\s*meta\b/.test(m.replace(metaRe, ''))) throw new Error(`${id}: import.meta other than import.meta.url`);
  edits.sort((a, b) => b[0] - a[0]);
  let body = src;
  for (const [a, b, r] of edits) body = body.slice(0, a) + r + body.slice(b);
  const exp = exports.map((e) => (typeof e === 'string' ? { name: e, local: e } : e));
  const names = new Set();
  for (const e of exp) { if (names.has(e.name)) throw new Error(`${id}: export ${e.name} twice`); names.add(e.name); }
  return { body, hoisted, imports, exports: exp };
}

/* ---------------- the module graph ---------------- */
function readModule(id) {
  const stub = STUBS[id];
  const file = stub ? path.join(HERE, stub) : path.join(SRC, id);
  return { id, file, stub: Boolean(stub), src: lf(fs.readFileSync(file, 'utf8')) };
}
export function collect() {
  const mods = new Map(), order = [], visiting = new Set();
  const visit = (id) => {
    if (BUILTINS.includes(id)) return;
    if (mods.has(id)) return;
    if (visiting.has(id)) throw new Error(`import cycle through ${id}: the build expects none`);
    visiting.add(id);
    const mod = readModule(id);
    mod.t = transformModule(mod.src, id);
    for (const im of mod.t.imports) {
      if (!im.spec.startsWith('node:') && im.spec !== 'viem' && !/^[\w./-]+\.js$/.test(im.spec)) throw new Error(`${id}: package import ${im.spec}`);
      if (im.spec.startsWith('node:') && !BUILTINS.includes(im.spec)) throw new Error(`${id}: ${im.spec} is not provided by runtime.js`);
      visit(im.spec);
    }
    visiting.delete(id);
    mods.set(id, mod); order.push(id);
  };
  for (const e of ENTRIES) visit(e);
  // every imported name must be exported by the module that is imported (a stub that lacks one fails the build)
  for (const id of order) for (const im of mods.get(id).t.imports) {
    if (BUILTINS.includes(im.spec)) continue;
    const have = new Set(mods.get(im.spec).t.exports.map((e) => e.name));
    for (const nm of im.names) if (nm !== '*' && !have.has(nm)) throw new Error(`${id} imports ${nm} from ${im.spec}, which does not export it`);
  }
  // the data files a module reads next to itself: new URL('./<file>', import.meta.url)
  const data = new Map();
  for (const id of order) {
    const mod = mods.get(id);
    if (mod.stub) continue;
    for (const x of mod.src.matchAll(/new URL\(\s*'\.\/([\w.-]+)'\s*,\s*import\.meta\.url\s*\)/g)) {
      const rel = path.posix.join(path.posix.dirname(id), x[1]);
      if (!data.has(rel)) data.set(rel, lf(fs.readFileSync(path.join(SRC, rel), 'utf8')));
    }
  }
  return { mods, order, data };
}

export function build() {
  const { mods, order, data } = collect();
  const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'server', 'package.json'), 'utf8')).version;
  const files = {};
  for (const id of order) if (!mods.get(id).stub) files[id] = sha(mods.get(id).src);
  for (const [rel, text] of data) files[rel] = sha(text);
  const stubs = {};
  for (const id of order) if (mods.get(id).stub) stubs[id] = sha(mods.get(id).src);
  const runtimeHash = sha(lf(fs.readFileSync(path.join(HERE, 'runtime.js'), 'utf8')));
  const sourceHash = sha(Object.keys(files).sort().map((k) => `${k} ${files[k]}\n`).join(''));
  const L = [];
  L.push('// GENERATED by site/app/engine/build.mjs from server/src. Do not edit: run `node site/app/engine/build.mjs`.');
  L.push(`// leeway-mcp ${version}; sources sha256 ${sourceHash} (CI: \`node site/app/engine/build.mjs --check\`).`);
  L.push('// Each module below is the server file with its import / export statements rewritten (see build.mjs); the rest of');
  L.push('// its text is unchanged. Stubs (not server code): ' + Object.keys(stubs).join(', ') + '.');
  L.push('/* eslint-disable */');
  L.push("import { createRuntime } from './runtime.js';");
  L.push('');
  L.push(`export const ENGINE = Object.freeze(${JSON.stringify({ version, sourceHash, runtime: runtimeHash, files, stubs, modules: order })});`);
  L.push(`const DATA = ${JSON.stringify(Object.fromEntries([...data].map(([rel, text]) => [VIRTUAL_ROOT + rel, text])))};`);
  L.push('');
  L.push('/**');
  L.push(' * A fresh, isolated copy of the engine: its own (in-memory) state folder, environment, clock and random source.');
  L.push(' * `env`: the whole environment the server would read (LEEWAY_* settings; HOME defaults to /home/agent). `now`: the');
  L.push(' * clock start (ms). `seed`: the random source (ids). Returns { mod(id), policy, approvals, owner, clock, fs, logs, env, runtime }');
  L.push(' * (runtime: the process, Buffer, Date and timers of this engine, for a bundle that adds server modules on top: screens/verify).');
  L.push(' */');
  L.push('export function createEngine({ env = {}, now, seed, files = {} } = {}) {');
  L.push("  const rt = createRuntime({ env: { HOME: '/home/agent', ...env }, now, seed, files: { ...DATA, ...files } });");
  L.push('  const { process, Buffer, Date, Atomics, SharedArrayBuffer, console } = rt;');
  L.push('  const { setTimeout, setInterval, setImmediate, clearTimeout, clearInterval, clearImmediate } = rt.timers;');
  L.push('  const defs = {};');
  for (const id of order) {
    const { t } = mods.get(id);
    L.push(`  // ---------------------------------------------------------------- ${mods.get(id).stub ? `stub ${STUBS[id]}` : `server/src/${id}`}`);
    L.push(`  defs[${JSON.stringify(id)}] = function (__req) {`);
    for (const h of t.hoisted) L.push(`  ${h}`);
    L.push(t.body);
    L.push(`  return Object.freeze({ ${t.exports.map((e) => `get ${e.name}() { return ${e.local}; }`).join(', ')} });`);
    L.push('  };');
  }
  L.push('  const done = new Map(), busy = new Set();');
  L.push('  const __req = (id) => {');
  L.push('    if (rt.modules[id]) return rt.modules[id];');
  L.push('    if (done.has(id)) return done.get(id);');
  L.push("    if (!defs[id]) throw new Error(`leeway-engine: no module ${id}`);");
  L.push("    if (busy.has(id)) throw new Error(`leeway-engine: import cycle through ${id}`);");
  L.push('    busy.add(id); const m = defs[id](__req); busy.delete(id); done.set(id, m); return m;');
  L.push('  };');
  L.push(`  for (const id of ${JSON.stringify(ENTRIES)}) __req(id);`);
  L.push("  return { mod: __req, policy: __req('policy.js'), approvals: __req('approvals.js'), owner: __req('owner.js'), clock: rt.clock, fs: rt.fs, logs: rt.logs, env: rt.process.env, runtime: rt };");
  L.push('}');
  L.push('');
  return L.join('\n');
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const text = build();
  if (process.argv.includes('--check')) {
    const have = fs.existsSync(OUT) ? lf(fs.readFileSync(OUT, 'utf8')) : '';
    if (have !== text) {
      console.error('✕ site/app/engine/leeway-engine.js is stale: server/src (or runtime.js, a stub or build.mjs) changed. Run `node site/app/engine/build.mjs` and commit it.');
      process.exitCode = 1;
    } else console.log(`✓ site/app/engine/leeway-engine.js matches server/src (${text.length} bytes)`);
  } else {
    fs.writeFileSync(OUT, text);
    console.log(`wrote ${path.relative(ROOT, OUT)} (${text.length} bytes)`);
  }
}
