// What may never be in an extension page: anything that loads from the network. The extension CSP restricts only
// script-src, so remote styles, fonts, images and frames would load; pack.mjs runs these checks on every page, every
// stylesheet and the page-side scripts before it builds, and test/popup.test.mjs runs them on hostile samples.
// Pure, no imports. Each function returns a list of findings (empty: clean).

// a URL that leaves the extension: http(s)://, protocol-relative //, or any other scheme but the extension's own
const REMOTE = /^\s*(?:(?:https?|ftp|wss?):)?\/\//i;
// HTML attributes that load something (every element but <a>, whose href only navigates when clicked)
const LOADING = new Set(['src', 'href', 'srcset', 'imagesrcset', 'poster', 'data', 'action', 'formaction', 'background', 'xlink:href', 'manifest', 'ping', 'longdesc', 'codebase', 'archive', 'cite']);

/** Remote loads in CSS text: url(), @import (any), image-set() with a quoted remote URL. */
export function cssRemote(css, where = 'css') {
  const out = [];
  const text = String(css ?? '').replace(/\/\*[\s\S]*?\*\//g, '');
  if (/@import\b/i.test(text)) out.push(`${where}: @import`);
  for (const [, , u] of text.matchAll(/url\(\s*(["']?)([^"')]*)\1\s*\)/gi)) if (REMOTE.test(u)) out.push(`${where}: url(${u.trim()})`);
  for (const [, body] of text.matchAll(/image-set\(([^;{}]*)\)/gi)) for (const [, , u] of body.matchAll(/(["'])([^"']*)\1/g)) if (REMOTE.test(u)) out.push(`${where}: image-set(${u.trim()})`);
  return out;
}

/** Remote loads in an HTML page: loading attributes on any element but <a>, <style> blocks, style="" attributes, <meta http-equiv=refresh>. */
export function htmlRemote(html, where = 'html') {
  const out = [];
  const src = String(html ?? '').replace(/<!--[\s\S]*?-->/g, '');
  for (const [, css] of src.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) out.push(...cssRemote(css, `${where} <style>`));
  for (const [, tag, attrs] of src.matchAll(/<([a-zA-Z][\w:-]*)\b((?:[^>"']|"[^"]*"|'[^']*')*)>/g)) {
    const name = tag.toLowerCase();
    const list = [...attrs.matchAll(/([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)].map(([, k, a, b, c]) => [k.toLowerCase(), a ?? b ?? c ?? '']);
    for (const [k, v] of list) {
      if (k === 'style') out.push(...cssRemote(v, `${where} <${name} style>`));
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
  for (const re of [/\bfetch\s*\(/, /\bXMLHttpRequest\b/, /\bWebSocket\b/, /\bEventSource\b/, /\bsendBeacon\b/, /\bnew\s+Image\b/, /\bimportScripts\b/, /\.src\s*=/, /\bimport\s*\(/, /\bnew\s+Worker\b/]) {
    if (re.test(text)) out.push(`${where}: ${re.source}`);
  }
  return out;
}
