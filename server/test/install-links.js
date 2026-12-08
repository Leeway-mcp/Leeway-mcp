// One-click installs (offline): every "Add to Cursor" / "Install in VS Code" link in the README and on the site
// decodes to exactly the README's one-click config, the Claude Code line sets the same profile, the Claude Desktop
// bundle starts with the same safe defaults, the site button and the release workflow agree on the stable asset
// name, the button switch (mcpb-button.mjs) produces markup the claims check accepts, and glama.json is valid.
//
// Link formats (checked 2026-12-08):
//   Cursor   cursor://anysphere.cursor-deeplink/mcp/install?name=<name>&config=<base64 of JSON.stringify(server entry)>
//            (web form for READMEs: https://cursor.com/install-mcp?name=...&config=...)
//   VS Code  vscode:mcp/install?<encodeURIComponent(JSON.stringify({ name, ...server entry }))>, vscode-insiders: alike
//            (web form for READMEs: https://vscode.dev/redirect?url=<encodeURIComponent(vscode: link)>)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MCPB_ASSET, MCPB_URL, mcpbVersionedAsset, resolveMcpConfig } from '../scripts/mcpb-config.mjs';
import { pageState, switchDevelopers, switchPage, switchReadme } from '../scripts/mcpb-button.mjs';
import { catalogue } from '../src/profiles.js';

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (...p) => fs.readFileSync(path.join(root, ...p), 'utf8');
const json = (v) => JSON.stringify(v);

/* ---------- 1. the README's one-click config ---------- */
const readme = read('README.md');
const block = readme.match(/<!-- one-click config:[^>]*-->\r?\n```json\r?\n([\s\S]*?)\r?\n```/)?.[1];
check('README has the marked one-click config block', Boolean(block));
const entry = block ? JSON.parse(block).mcpServers?.leeway : null;
check('README config: mcpServers.leeway runs npx -y leeway-mcp', entry?.command === 'npx' && json(entry?.args) === json(['-y', 'leeway-mcp']), json(entry));
check('README config: only the server entry keys (command, args, env)', entry && json(Object.keys(entry)) === json(['command', 'args', 'env']), json(entry && Object.keys(entry)));
check('README config: readonly profile, signing off, $50/day, $25/tx (the safe default the docs recommend)',
  json(entry?.env) === json({ LEEWAY_PROFILE: 'readonly', LEEWAY_EXECUTION: 'off', LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25' }), json(entry?.env));
const env = entry?.env || {};
check('README config: the readonly profile lists no signing tool', catalogue(env).profiles.readonly.every((t) => !['send_transaction', 'execute_swap', 'x402_pay', 'revoke_allowance'].includes(t)));

/* ---------- 2. every deep link decodes to exactly that entry ---------- */
const decode = (raw) => {
  const u = raw.replace(/&amp;/g, '&');
  if (u.startsWith('https://vscode.dev/redirect?')) {
    const inner = new URL(u).searchParams.get('url');
    return { ...decode(inner), kind: `redirect:${inner.slice(0, inner.indexOf(':'))}` };
  }
  if (/^(cursor:\/\/anysphere\.cursor-deeplink\/mcp\/install|https:\/\/cursor\.com\/install-mcp)\?/.test(u)) {
    // read the query the way a URL parser does: a raw "+" would turn into a space and break the base64
    const q = new URLSearchParams(u.slice(u.indexOf('?') + 1));
    const cfg = Buffer.from(q.get('config') || '', 'base64').toString('utf8');
    return { kind: u.startsWith('cursor:') ? 'cursor' : 'cursor-web', name: q.get('name'), text: cfg, b64: q.get('config') };
  }
  const m = u.match(/^(vscode|vscode-insiders):mcp\/install\?(.*)$/);
  if (m) return { kind: m[1], text: decodeURIComponent(m[2]) };
  return { kind: 'unknown', text: '' };
};
const want = { cursor: json(entry), vscode: json({ name: 'leeway', type: 'stdio', ...entry }) };
const sources = [['README.md', readme], ...['index.html', 'docs.html', 'developers.html', 'compare.html'].map((f) => [`site/${f}`, read('site', f)])];
const found = {};
for (const [file, text] of sources) {
  const links = [...text.matchAll(/href="([^"]*(?:install-mcp\?|mcp\/install\?|mcp%2Finstall%3F)[^"]*)"/g)].map((x) => x[1]);
  for (const raw of links) {
    const d = decode(raw);
    found[file] = [...(found[file] || []), d.kind.replace(/^redirect:/, 'redirect-')];
    if (d.kind.includes('cursor')) {
      check(`${file} ${d.kind}: name=leeway`, d.name === 'leeway', d.name);
      check(`${file} ${d.kind}: config is plain base64 with no "+" (survives URL parsing)`, /^[A-Za-z0-9/]+={0,2}$/.test(d.b64 || '') && !d.b64.includes('+'), d.b64);
      check(`${file} ${d.kind}: decodes to exactly the README config`, d.text === want.cursor, d.text);
    } else if (/vscode/.test(d.kind)) {
      check(`${file} ${d.kind}: decodes to exactly the README config (+ name, type stdio)`, d.text === want.vscode, d.text);
    } else check(`${file}: install link has a known format`, false, raw.slice(0, 80));
  }
}
const has = (file, kinds) => kinds.every((k) => (found[file] || []).includes(k));
check('README links Cursor (web), VS Code and VS Code Insiders (vscode.dev redirect)', has('README.md', ['cursor-web', 'redirect-vscode', 'redirect-vscode-insiders']), json(found['README.md']));
for (const f of ['site/index.html', 'site/docs.html']) check(`${f} links Cursor, VS Code and VS Code Insiders`, has(f, ['cursor', 'vscode', 'vscode-insiders']), json(found[f]));
check('site/developers.html links Cursor (web), VS Code and VS Code Insiders', has('site/developers.html', ['cursor-web', 'redirect-vscode', 'redirect-vscode-insiders']), json(found['site/developers.html']));

/* ---------- 3. Claude Code line: same server, same profile, signing off ---------- */
for (const [file, text] of [['README.md', readme], ['site/index.html', sources[1][1]], ['site/docs.html', sources[2][1]]]) {
  const lines = [...text.matchAll(/claude mcp add ([^\n<"`]*?)-- npx -y leeway-mcp(?=[\s<"`])/g)].map((x) => x[1]);
  check(`${file}: has a "claude mcp add ... -- npx -y leeway-mcp" line`, lines.length > 0);
  for (const l of lines) {
    const e = Object.fromEntries([...l.matchAll(/-e (\w+)=(\S+)/g)].map((x) => [x[1], x[2]]));
    check(`${file}: claude mcp add sets LEEWAY_PROFILE=${env.LEEWAY_PROFILE} and LEEWAY_EXECUTION=${env.LEEWAY_EXECUTION}`, e.LEEWAY_PROFILE === env.LEEWAY_PROFILE && e.LEEWAY_EXECUTION === env.LEEWAY_EXECUTION, l);
  }
}

/* ---------- 4. Claude Desktop bundle: same safe start, stable asset name everywhere ---------- */
const manifest = JSON.parse(read('server', 'mcpb', 'manifest.json'));
const pkg = JSON.parse(read('server', 'package.json'));
check('mcpb manifest version equals server/package.json', manifest.version === pkg.version, `${manifest.version} vs ${pkg.version}`);
const def = resolveMcpConfig(manifest, '/bundle');
check('mcpb defaults: node runs the bundled entry point', def.command === 'node' && json(def.args) === json(['/bundle/server/src/index.js']) && manifest.server.entry_point === 'server/src/index.js', json(def));
check('mcpb defaults: readonly profile like the one-click config', def.env.LEEWAY_PROFILE === env.LEEWAY_PROFILE, def.env.LEEWAY_PROFILE);
check('mcpb defaults: signing off ("false" is read as off)', def.env.LEEWAY_EXECUTION === 'false');
check('mcpb defaults: the same daily and per-tx limits', def.env.LEEWAY_DAILY_LIMIT_USD === env.LEEWAY_DAILY_LIMIT_USD && def.env.LEEWAY_PER_TX_LIMIT_USD === env.LEEWAY_PER_TX_LIMIT_USD, json(def.env));
check('mcpb defaults: signing only on base-sepolia, no allowlist, no Telegram', def.env.LEEWAY_EXECUTION_CHAINS === 'base-sepolia' && def.env.LEEWAY_ALLOWLIST === '' && def.env.LEEWAY_TELEGRAM_BOT_TOKEN === '' && def.env.LEEWAY_TELEGRAM_CHAT_ID === '', json(def.env));
check('mcpb: the Telegram token and chat id are sensitive fields', manifest.user_config.telegram_bot_token.sensitive === true && manifest.user_config.telegram_chat_id.sensitive === true);
let undeclared = null;
try { resolveMcpConfig({ server: { mcp_config: { command: 'node', args: ['${user_config.nope}'] } }, user_config: {} }, '/b'); } catch (e) { undeclared = e.message; }
check('resolveMcpConfig refuses an undeclared user_config reference', /undeclared/.test(undeclared || ''), undeclared);

check('stable asset URL is .../releases/latest/download/leeway-mcp.mcpb', MCPB_URL === 'https://github.com/Leeway-mcp/Leeway-mcp/releases/latest/download/leeway-mcp.mcpb' && MCPB_ASSET === 'leeway-mcp.mcpb');
const build = read('server', 'scripts', 'build-mcpb.mjs');
check('build-mcpb.mjs writes leeway-mcp-<version>.mcpb and the stable copy', build.includes('mcpbVersionedAsset(version)') && build.includes('MCPB_ASSET') && mcpbVersionedAsset('1.2.3') === 'leeway-mcp-1.2.3.mcpb');
const release = read('.github', 'workflows', 'release.yml');
check('release.yml runs on v* tags', /tags:\s*\[[^\]]*'v\*'[^\]]*\]/.test(release));
check('release.yml builds with build-mcpb.mjs and uploads leeway-mcp-$V.mcpb and leeway-mcp.mcpb', release.includes('node server/scripts/build-mcpb.mjs') && release.includes('"server/dist/leeway-mcp-$V.mcpb"') && release.includes(`server/dist/${MCPB_ASSET}`));
check('release.yml uses no secret beyond GITHUB_TOKEN', !/secrets\.(?!GITHUB_TOKEN\b)/.test(release));
check('release.yml never marks a Guard release "latest"', /make_latest:\s*'false'/.test(release));
check('npm-publish.yml no longer builds the bundle (one place: release.yml)', !read('.github', 'workflows', 'npm-publish.yml').includes('build-mcpb'));

/* ---------- 5. the site button: honest now, and the switch keeps it honest ---------- */
for (const f of ['index.html', 'docs.html']) {
  const html = read('site', f);
  const s = pageState(html);
  check(`site/${f}: the Claude Desktop button is either "soon" or a live download`, s === 'soon' || s === 'live', s);
  if (s === 'soon') {
    check(`site/${f}: the "soon" button links nothing and names the stable URL`, html.includes(`data-mcpb-url="${MCPB_URL}"`) && !/href="[^"]*\.mcpb"/.test(html));
    const live = switchPage(html);
    check(`site/${f}: mcpb-button.mjs switches it to one download link of the stable URL`, pageState(live) === 'live' && live.split(`href="${MCPB_URL}"`).length === 2 && !live.includes('coming with the next release') && !live.includes('Until it ships'));
    check(`site/${f}: the switch changes nothing else`, live.length - html.length < 400 && live.slice(0, html.indexOf('data-install-link="mcpb"') - 40) === html.slice(0, html.indexOf('data-install-link="mcpb"') - 40));
    check(`site/${f}: switching twice is a no-op`, switchPage(live) === live);
  }
}
const dev = read('site', 'developers.html');
if (!dev.includes(`href="${MCPB_URL}"`)) {
  const devLive = switchDevelopers(dev);
  check('site/developers.html: mcpb-button.mjs links the bundle in the Claude Desktop sentence, nothing else', devLive.split(`href="${MCPB_URL}"`).length === 2 && devLive.length - dev.length < 300 && switchDevelopers(devLive) === devLive);
}
const readmeLive = switchReadme(readme);
check('README: mcpb-button.mjs points the Claude Desktop line at the stable URL', readmeLive.includes(`(${MCPB_URL})`) && readmeLive.split('\n').length === readme.split('\n').length);
check('README: until then, the Claude Desktop line says no release has the bundle', /\*\*Claude Desktop\*\*:.*no release has one yet/.test(readme) || readme.includes(`(${MCPB_URL})`));

/* ---------- 6. directory manifest ---------- */
const glama = JSON.parse(read('glama.json'));
check('glama.json: Glama schema and at least one maintainer (GitHub usernames)', glama.$schema === 'https://glama.ai/mcp/schemas/server.json' && Array.isArray(glama.maintainers) && glama.maintainers.length > 0 && glama.maintainers.every((m) => /^[A-Za-z0-9-]{1,39}$/.test(m)), json(glama));

console.log(failed ? `\n${failed} install link check(s) failed` : '\nall install link checks passed');
process.exitCode = failed ? 1 : 0;
