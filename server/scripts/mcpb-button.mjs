#!/usr/bin/env node
// Turns the site's Claude Desktop button from "coming with the next release" into a download link, but only once
// the bundle is really downloadable. Owner step after a v* tag: the `mcpb` job of .github/workflows/release.yml
// attaches leeway-mcp.mcpb to the release, then
//   node server/scripts/mcpb-button.mjs            HEADs MCPB_URL (redirects followed) and stops unless it answers 200,
//                                                  then edits site/index.html, site/docs.html, the Claude Desktop
//                                                  sentence of site/developers.html and the README's
//                                                  "**Claude Desktop**" install line; commit the result
//   node server/scripts/mcpb-button.mjs --status   prints whether each page links the bundle and whether it exists
// After the switch, check-site-claims.mjs HEAD-checks the live link on every CI run, so the button cannot outlive
// the asset. Edits nothing when a page is already switched; exit 1 on any error.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MCPB_URL } from './mcpb-config.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PAGES = ['site/index.html', 'site/docs.html'];
const SOON = /<span class="ib__btn ib__btn--soon" data-install-link="mcpb" data-mcpb-url="([^"]+)" aria-disabled="true">[^<]*<em>[^<]*<\/em><\/span>/;
const LIVE = `<a class="ib__btn ib__btn--gold" data-install-link="mcpb" href="${MCPB_URL}" download>Download leeway-mcp.mcpb <i>↓</i></a>`;
// the note under the button: "A one-click bundle: ... Until it ships, ..." on both pages
const NOTE = /<p class="ib__note">A one-click bundle:[^]*?<\/p>/;
const LIVE_NOTE = '<p class="ib__note">Double-click the file, or drag it into Claude Desktop → Settings → Extensions. It starts read-only (<code>readonly</code> profile, signing off); the tool profile, limits, chains and Telegram are set in its settings form.</p>';
const DEV_SOON = '<p class="dv-small">Claude Desktop: a one-click <code>.mcpb</code> bundle is planned and no release has one attached yet; use the config block in the <a href="docs.html#clients">client setup</a>.</p>';
const DEV_LIVE = `<p class="dv-small">Claude Desktop: download the one-click bundle <a href="${MCPB_URL}">leeway-mcp.mcpb</a> (read-only by default) and double-click it, or use the config block in the <a href="docs.html#clients">client setup</a>.</p>`;
const README_LINE = /^\*\*Claude Desktop\*\*:.*$/m;
const README_LIVE = `**Claude Desktop**: download [\`leeway-mcp.mcpb\`](${MCPB_URL}) (the bundle attached to the latest release) and double-click it. It starts read-only (\`readonly\` profile, signing off); the tool profile, limits, chains and Telegram are set in a settings form. Or paste the JSON below into \`claude_desktop_config.json\`.`;

// Pure edits, exported for test/install-links.js. Each throws when the markup it expects is missing.
export const pageState = (html) => (html.includes(LIVE) ? 'live' : SOON.test(html) ? 'soon' : 'unknown');
export function switchPage(html) {
  const s = pageState(html);
  if (s === 'live') return html;
  if (s !== 'soon') throw new Error('the Claude Desktop button markup was not found');
  if (html.match(SOON)[1] !== MCPB_URL) throw new Error(`data-mcpb-url is not ${MCPB_URL}`);
  const at = html.search(SOON);
  const noteAt = html.slice(at).search(NOTE);
  if (noteAt < 0 || noteAt > 400) throw new Error('the note under the Claude Desktop button was not found');
  return html.slice(0, at) + html.slice(at).replace(SOON, LIVE).replace(NOTE, LIVE_NOTE);
}
export function switchDevelopers(html) {
  if (html.includes(DEV_LIVE)) return html;
  if (!html.includes(DEV_SOON)) throw new Error('the Claude Desktop sentence in developers.html was not found');
  return html.replace(DEV_SOON, DEV_LIVE);
}
export function switchReadme(md) {
  if (md.includes(README_LIVE)) return md;
  if (!README_LINE.test(md)) throw new Error('the "**Claude Desktop**:" install line was not found');
  return md.replace(README_LINE, README_LIVE);
}

const head = async () => {
  try { return (await fetch(MCPB_URL, { method: 'HEAD', redirect: 'follow', signal: AbortSignal.timeout(20000) })).status; } catch (e) { return e.name; }
};
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

async function main() {
  const status = await head();
  if (process.argv.includes('--status')) {
    for (const f of PAGES) console.log(`${f}: ${pageState(read(f))}`);
    console.log(`${MCPB_URL}: HTTP ${status}`);
    return;
  }
  if (status !== 200) throw new Error(`${MCPB_URL} answers HTTP ${status}: no release has leeway-mcp.mcpb yet (or "latest" is not a server release). Nothing changed.`);
  const how = { 'README.md': switchReadme, 'site/developers.html': switchDevelopers };
  const edits = [...PAGES, 'site/developers.html', 'README.md'].map((f) => { const before = read(f); return [f, before, (how[f] || switchPage)(before)]; });
  for (const [f, before, after] of edits) {
    if (after === before) { console.log(`= ${f} already links the bundle`); continue; }
    fs.writeFileSync(path.join(root, f), after);
    console.log(`✓ ${f}: now links ${MCPB_URL}`);
  }
  console.log('\nNext: node server/scripts/check-site-claims.mjs, then commit site/index.html, site/docs.html, site/developers.html and README.md.');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(`✕ ${e.message}`); process.exit(1); });
}
