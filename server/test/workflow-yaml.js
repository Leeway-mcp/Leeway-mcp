// A small YAML reader for GitHub workflow files, shared by test/release-workflow.js and test/workflow-id-token.js (no new
// dependency). It refuses anchors, aliases, tags and tabs instead of guessing.
/* ---------------- a small YAML reader for GitHub workflow files ---------------- */
// Block mappings and sequences, flow {..} and [..], quoted and plain scalars, | and > block scalars, comments.
// Anything else throws, so the test fails loudly instead of checking a half-read file.
export function parseYaml(text, label = 'yaml') {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let i = 0;
  const err = (msg) => { throw new Error(`${label} line ${i + 1}: ${msg}`); };
  const indentOf = (l) => l.match(/^ */)[0].length;
  const isBlank = (l) => /^\s*(#.*)?$/.test(l);
  const next = () => { while (i < lines.length && isBlank(lines[i])) i++; return i < lines.length; };
  const stripComment = (s) => {
    let q = null;
    for (let k = 0; k < s.length; k++) {
      const c = s[k];
      if (q) {
        if (q === '"' && c === '\\') { k++; continue; }
        if (c === q) { if (q === "'" && s[k + 1] === "'") { k++; continue; } q = null; }
        continue;
      }
      if ((c === "'" || c === '"') && (k === 0 || /[\s[{,:]/.test(s[k - 1]))) { q = c; continue; }
      if (c === '#' && (k === 0 || /\s/.test(s[k - 1]))) return s.slice(0, k).trimEnd();
    }
    if (q) err('unterminated quote');
    return s.trimEnd();
  };
  const unquote = (s) => {
    if (s.startsWith("'")) { if (!s.endsWith("'") || s.length < 2) err(`bad single-quoted scalar ${s}`); return s.slice(1, -1).replace(/''/g, "'"); }
    if (s.startsWith('"')) { try { return JSON.parse(s); } catch { err(`bad double-quoted scalar ${s}`); } }
    return s;
  };
  const scalar = (s) => {
    if (s === '' || s === '~' || s === 'null') return null;
    if (/^[&*!%@`]/.test(s)) err(`anchors, aliases, tags and reserved indicators are not supported: ${s}`);
    if (s[0] === '{' || s[0] === '[') return flow(s);
    if (s[0] === "'" || s[0] === '"') return unquote(s);
    if (s === 'true' || s === 'false') return s === 'true';
    if (/^-?\d+$/.test(s)) return Number(s);
    return s;
  };
  const flow = (src) => {
    let p = 0;
    const ws = () => { while (src[p] === ' ') p++; };
    const atom = (stopAtColon) => {
      ws();
      if (src[p] === "'" || src[p] === '"') {
        const q = src[p]; let k = p + 1;
        for (; k < src.length; k++) {
          if (q === '"' && src[k] === '\\') { k++; continue; }
          if (src[k] === q) { if (q === "'" && src[k + 1] === "'") { k++; continue; } break; }
        }
        if (k >= src.length) err('unterminated quote in flow value');
        const raw = src.slice(p, k + 1); p = k + 1; return raw;
      }
      let k = p;
      while (k < src.length && !',]}'.includes(src[k]) && !(stopAtColon && src[k] === ':')) k++;
      const raw = src.slice(p, k).trim(); p = k; return raw;
    };
    const val = () => {
      ws();
      if (src[p] === '{') {
        p++; const o = {}; ws();
        if (src[p] === '}') { p++; return o; }
        for (;;) {
          const k = unquote(atom(true)); ws();
          if (src[p] !== ':') err('expected ":" in flow mapping');
          p++;
          if (Object.hasOwn(o, k)) err(`duplicate key ${k}`);
          o[k] = val(); ws();
          if (src[p] === ',') { p++; continue; }
          if (src[p] === '}') { p++; return o; }
          err('expected "," or "}" in flow mapping');
        }
      }
      if (src[p] === '[') {
        p++; const a = []; ws();
        if (src[p] === ']') { p++; return a; }
        for (;;) {
          a.push(val()); ws();
          if (src[p] === ',') { p++; continue; }
          if (src[p] === ']') { p++; return a; }
          err('expected "," or "]" in flow sequence');
        }
      }
      return scalar(atom(false));
    };
    const v = val(); ws();
    if (p !== src.length) err(`trailing text after flow value: ${src.slice(p)}`);
    return v;
  };
  const splitKey = (s) => {
    if (s[0] === '{' || s[0] === '[' || s[0] === '-' && (s[1] === ' ' || s.length === 1)) return null;
    let q = null;
    for (let k = 0; k < s.length; k++) {
      const c = s[k];
      if (q) { if (c === q) q = null; continue; }
      if (k === 0 && (c === '"' || c === "'")) { q = c; continue; }
      if (c === ':' && (k + 1 === s.length || s[k + 1] === ' ')) return [unquote(s.slice(0, k).trim()), s.slice(k + 1).trim()];
    }
    return null;
  };
  const block = (header, parentIndent) => {
    const out = []; let bi = null;
    while (i < lines.length) {
      const l = lines[i];
      if (l.trim() === '') { out.push(''); i++; continue; }
      const ind = indentOf(l);
      if (ind <= parentIndent) break;
      if (/^ *\t/.test(l)) err('tab in indentation');
      if (bi === null) bi = ind;
      if (ind < bi) err('block scalar line less indented than its first line');
      out.push(l.slice(bi)); i++;
    }
    while (out.length && out[out.length - 1] === '') out.pop();
    const textOut = header[0] === '>' ? out.join(' ').replace(/ {2,}/g, ' ') : out.join('\n');
    return header.endsWith('-') ? textOut : `${textOut}\n`;
  };
  const value = (rest, indent) => {
    if (rest === '') {
      if (!next()) return null;
      const ind = indentOf(lines[i]);
      const s = lines[i].slice(ind);
      if (ind > indent) return node(ind);
      if (ind === indent && (s.startsWith('- ') || s.trimEnd() === '-')) return seq(indent);
      return null;
    }
    if (/^[|>][-+]?$/.test(rest)) return block(rest, indent);
    if (/^[|>]/.test(rest)) err(`unsupported block scalar header ${rest}`);
    return scalar(rest);
  };
  const map = (indent) => {
    const o = {};
    while (next()) {
      const l = lines[i]; const ind = indentOf(l);
      if (ind < indent) break;
      if (ind > indent) err('unexpected indentation');
      if (/^ *\t/.test(l)) err('tab in indentation');
      const s = stripComment(l.slice(indent));
      if (s.startsWith('- ') || s === '-') break;
      if (s === '---' || s === '...' || s.startsWith('? ')) err(`unsupported construct ${s}`);
      const kv = splitKey(s);
      if (!kv) err(`expected "key: value", got ${s}`);
      const [k, rest] = kv;
      if (Object.hasOwn(o, k)) err(`duplicate key ${k}`);
      i++;
      o[k] = value(rest, indent);
    }
    return o;
  };
  const seq = (indent) => {
    const a = [];
    while (next()) {
      const l = lines[i]; const ind = indentOf(l);
      if (ind < indent) break;
      if (ind > indent) err('unexpected indentation in sequence');
      const raw = l.slice(indent);
      if (!(raw.startsWith('- ') || raw.trimEnd() === '-')) break;
      const after = stripComment(raw.slice(1));
      const inner = after.trimStart();
      const innerIndent = indent + 1 + (after.length - inner.length);
      if (inner === '') { i++; a.push(value('', indent)); continue; }
      if (splitKey(inner) && inner[0] !== "'" && inner[0] !== '"') { lines[i] = ' '.repeat(innerIndent) + inner; a.push(map(innerIndent)); continue; }
      i++;
      a.push(/^[|>]/.test(inner) ? block(inner, indent) : scalar(inner));
    }
    return a;
  };
  const node = (indent) => {
    const s = lines[i].slice(indent);
    return s.startsWith('- ') || s.trimEnd() === '-' ? seq(indent) : map(indent);
  };
  if (!next()) return null;
  if (indentOf(lines[i]) !== 0) err('the document must start at column 0');
  const doc = node(0);
  if (next()) err('text after the document');
  return doc;
}

