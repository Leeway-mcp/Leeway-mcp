// What may never be in an extension page: anything that loads from the network. This lint is the second layer: the
// pages' own Content-Security-Policy meta tag (connect-src 'none', everything else 'self') is what the browser enforces.
// pack.mjs runs these checks on every page, every stylesheet and the page-side scripts before it builds, and
// test/popup.test.mjs runs them on hostile samples. A regex lint cannot parse HTML, CSS and JS in full: it catches honest
// mistakes and the known escape forms, not every possible one.
// Pure, no imports. Each function returns a list of findings (empty: clean).

// The first layer: every extension page carries exactly this policy as its first meta tag after the charset. The popup
// and the welcome page reach the network only through the background, so connect-src is 'none'.
export const PAGE_CSP = "default-src 'self'; connect-src 'none'; img-src 'self' data:; style-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'";
/** The page's CSP meta tags' content values (more than one, or none, is a finding for the caller). */
export function pageCsp(html) {
  const src = String(html ?? '').replace(/<!--[\s\S]*?--!?>/g, '');
  return [...src.matchAll(/<meta\b[^>]*http-equiv\s*=\s*["']?Content-Security-Policy["']?[^>]*>/gi)].map(([tag]) => /content\s*=\s*"([^"]*)"/i.exec(tag)?.[1] ?? null);
}

// URL parsing strips tabs and newlines, reads a backslash as a slash in http(s), and needs no slashes after a special
// scheme (https:evil.example is https://evil.example/). So after decoding: remote is any scheme but data: and the
// extension's own, or a leading pair of slashes in either direction.
const SAFE_SCHEME = /^(?:data|chrome-extension|moz-extension|safari-web-extension|extension):/i;
function remoteUrl(u) {
  const v = String(u ?? '').replace(/[\t\n\r]/g, '').trim();
  if (/^[\\/]{2}/.test(v)) return true;
  return /^[a-z][a-z0-9+.-]*:/i.test(v) && !SAFE_SCHEME.test(v);
}
const REMOTE = { test: remoteUrl };
// HTML character references in attribute values: numeric ones, and the named ones a URL can be spelled with
const NAMED = { colon: ':', sol: '/', bsol: '\\', tab: '\t', newline: '\n', period: '.', amp: '&', quot: '"', apos: "'", lpar: '(', rpar: ')', commat: '@', num: '#' };
const decodeHtml = (v) => String(v ?? '').replace(/&(?:#x([0-9a-f]+)|#(\d+)|([a-z]+));?/gi, (m, hex, dec, name) => {
  if (hex || dec) { const n = parseInt(hex ?? dec, hex ? 16 : 10); return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : ''; }
  return NAMED[name.toLowerCase()] ?? m;
});
// CSS escapes: \ plus 1-6 hex digits and one optional space, or \ plus any other character
const decodeCss = (t) => String(t ?? '').replace(/\\(?:([0-9a-f]{1,6})[ \t\n\r\f]?|([^\n0-9a-f]))/gi, (m, hex, ch) => (hex ? (parseInt(hex, 16) > 0 && parseInt(hex, 16) <= 0x10ffff ? String.fromCodePoint(parseInt(hex, 16)) : '') : ch));
// HTML attributes that load something (every element but <a>, whose href only navigates when clicked)
const LOADING = new Set(['src', 'href', 'srcset', 'imagesrcset', 'poster', 'data', 'action', 'formaction', 'background', 'xlink:href', 'manifest', 'ping', 'longdesc', 'codebase', 'archive', 'cite']);

/** Remote loads in CSS text: url(), @import (any), image-set() with a quoted remote URL. */
export function cssRemote(css, where = 'css') {
  const out = [];
  const text = decodeCss(String(css ?? '').replace(/\/\*[\s\S]*?\*\//g, ''));
  if (/@import\b/i.test(text)) out.push(`${where}: @import`);
  for (const [, , u] of text.matchAll(/url\(\s*(["']?)([^"')]*)\1\s*\)/gi)) if (REMOTE.test(u)) out.push(`${where}: url(${u.trim()})`);
  for (const [, body] of text.matchAll(/image-set\(([^;{}]*)\)/gi)) for (const [, , u] of body.matchAll(/(["'])([^"']*)\1/g)) if (REMOTE.test(u)) out.push(`${where}: image-set(${u.trim()})`);
  return out;
}

/** Remote loads in an HTML page: loading attributes on any element but <a>, <style> blocks, style="" attributes, <meta http-equiv=refresh>. */
export function htmlRemote(html, where = 'html') {
  const out = [];
  const src = String(html ?? '').replace(/<!--[\s\S]*?--!?>/g, ''); // a comment also ends at --!>
  for (const [, css] of src.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) out.push(...cssRemote(css, `${where} <style>`));
  for (const [, tag, attrs] of src.matchAll(/<([a-zA-Z][\w:-]*)\b((?:[^>"']|"[^"]*"|'[^']*')*)>/g)) {
    const name = tag.toLowerCase();
    const list = [...attrs.matchAll(/([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)].map(([, k, a, b, c]) => [k.toLowerCase(), decodeHtml(a ?? b ?? c ?? '')]);
    for (const [k, v] of list) {
      if (k === 'style') out.push(...cssRemote(v, `${where} <${name} style>`));
      if (k === 'srcdoc') out.push(`${where}: <${name} srcdoc>`); // a whole document in an attribute
      if (name === 'a' || !LOADING.has(k)) continue;
      const candidates = k.endsWith('srcset') ? v.split(',').map((x) => x.trim().split(/\s+/)[0]) : [v];
      for (const u of candidates) if (REMOTE.test(u)) out.push(`${where}: <${name} ${k}="${u.trim()}">`);
    }
    if (name === 'meta' && list.some(([k, v]) => k === 'http-equiv' && /refresh/i.test(v))) out.push(`${where}: <meta http-equiv=refresh>`);
    if (name === 'base') out.push(`${where}: <base>`);
  }
  return out;
}

/** Network calls in a page-side script (the popup and welcome page reach the network only through the background). */
export function pageScriptRemote(js, where = 'js') {
  const out = [];
  const text = String(js ?? '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/.*$/gm, '$1');
  for (const re of [/\bfetch\b/, /['"`]fe['"`]\s*\+/, /\bXMLHttpRequest\b/, /\bWebSocket\b/, /\bEventSource\b/, /\bsendBeacon\b/, /\bnew\s+(?:Image|Audio|FontFace|Worker|SharedWorker)\b/, /\bimportScripts\b/,
    /\.(?:src|href|srcset|poster|data|action)\s*=[^=]/, /\bsetAttribute\s*\(\s*['"`](?:src|href|srcset|poster|data|action|style|srcdoc)['"`]/i, /\bObject\.assign\s*\(\s*\w*(?:img|image|link|script|frame|audio|video|source)\w*\b/i,
    /\b(?:backgroundImage|listStyleImage|borderImage|cssText)\b/, /\bimport\s*\(/, /\.insertRule\b/, /\bsrcdoc\b/]) {
    if (re.test(text)) out.push(`${where}: ${re.source}`);
  }
  return out;
}
