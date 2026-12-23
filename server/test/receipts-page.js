// On-chain receipts page (site/receipts.html, site/js/receipts-core.js, site/receipts/runs.json). Offline.
//   - runs.json is well formed, uses the known token contracts and chain ids, and every hash appears once;
//   - the core verifies real receipts recorded from Base and Robinhood Chain mainnet (fixtures/receipts/recorded.json)
//     and refuses each kind of tampering: another recipient, amount, payer, block, a failed or missing receipt, a
//     receipt for another transaction, a transfer of another token, two transfers from the payer;
//   - verifyPayment reports an unreachable RPC as "unreachable", never as verified;
//   - the page loads only its own scripts (no third-party script), links every run's table, and is in the sitemap.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (!cond) failed++; };

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-receipts-'));
const copy = path.join(tmp, 'receipts-core.mjs'); // site/ has no package.json: load it as an ES module explicitly
fs.copyFileSync(path.join(root, 'site', 'js', 'receipts-core.js'), copy);
const core = await import(pathToFileURL(copy).href);

const doc = JSON.parse(fs.readFileSync(path.join(root, 'site', 'receipts', 'runs.json'), 'utf8'));
const rec = JSON.parse(fs.readFileSync(path.join(root, 'server', 'test', 'fixtures', 'receipts', 'recorded.json'), 'utf8'));
const html = fs.readFileSync(path.join(root, 'site', 'receipts.html'), 'utf8');
const sitemap = fs.readFileSync(path.join(root, 'site', 'sitemap.xml'), 'utf8');

/* ---------- runs.json ---------- */
check('runs.json passes the page\'s own shape check', core.checkRunsDoc(doc).length === 0, core.checkRunsDoc(doc).join('; '));
const KNOWN = { base: [8453, '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', 'USDC'], robinhood: [4663, '0x5fc5360d0400a0fd4f2af552add042d716f1d168', 'USDG'] };
for (const [k, [id, token, sym]] of Object.entries(KNOWN)) {
  const c = doc.chains[k];
  check(`${k}: chain id ${id}, ${sym} at ${token}, 6 decimals`, c && c.chainId === id && core.lower(c.token.address) === token && c.token.symbol === sym && c.token.decimals === 6);
}
check('RPCs are the public endpoints the page promises', doc.chains.base.rpc === 'https://mainnet.base.org' && doc.chains.robinhood.rpc === 'https://rpc.mainnet.chain.robinhood.com');
check('explorers: Basescan and the Robinhood Chain Blockscout', doc.chains.base.explorer === 'https://basescan.org' && doc.chains.robinhood.explorer === 'https://robinhoodchain.blockscout.com');
const siro = doc.runs.find((r) => r.id === 'siro-base'), octio = doc.runs.find((r) => r.id === 'octio-robinhood');
check('Siro run: 11 payments of 10000 base units ($0.01), the first ten on the session, the eleventh (PLTR) by the owner', siro && siro.payments.length === 11 && siro.amountRaw === '10000' && siro.payments.slice(0, 10).every((p) => p.approval === 'session') && siro.payments[10].label === 'PLTR' && siro.payments[10].approval === 'owner');
check('Octio run: one payment of 8623 USDG base units in block 143520070', octio && octio.payments.length === 1 && octio.amountRaw === '8623' && octio.payments[0].block === 143520070);
check('formatUnits: 10000 and 8623 with 6 decimals', core.formatUnits('10000', 6) === '0.01' && core.formatUnits('8623', 6) === '0.008623' && core.formatUnits('0', 6) === '0');
const bad = structuredClone(doc); bad.runs[0].payments[1].tx = bad.runs[0].payments[0].tx;
check('shape check: a duplicate hash is refused', core.checkRunsDoc(bad).some((p) => /duplicate/.test(p)));
const bad2 = structuredClone(doc); bad2.chains.base.rpc = 'http://mainnet.base.org';
check('shape check: a non-https RPC is refused', core.checkRunsDoc(bad2).length > 0);

/* ---------- recorded receipts ---------- */
const expectOf = (item) => {
  const run = doc.runs.find((r) => r.payments.some((p) => p.tx === item.tx));
  const p = run.payments.find((x) => x.tx === item.tx);
  return { tx: p.tx, block: p.block, token: doc.chains[run.chain].token.address, from: run.from, to: run.to, amountRaw: run.amountRaw };
};
for (const item of rec.items) {
  const e = expectOf(item);
  const r = core.checkReceipt(structuredClone(item.receipt), e);
  check(`${item.chain} ${item.tx.slice(0, 10)}: the recorded mainnet receipt verifies`, r.ok, r.reason);
  const mut = (name, f, want) => { const rc = structuredClone(item.receipt); const ex = { ...e }; f(rc, ex); const v = core.checkReceipt(rc, ex); check(`${item.chain} ${item.tx.slice(0, 10)}: ${name} is refused`, !v.ok && (!want || want.test(v.reason)), v.reason); };
  const tlog = (rc) => rc.logs.find((l) => l.topics[0] === core.TRANSFER_TOPIC);
  mut('another recipient', (_, ex) => { ex.to = '0x' + '1'.repeat(40); }, /paid to/);
  mut('another amount', (_, ex) => { ex.amountRaw = '10001'; }, /amount/);
  mut('another payer', (_, ex) => { ex.from = '0x' + '2'.repeat(40); }, /agent wallet/);
  mut('another block', (_, ex) => { ex.block += 1; }, /block/);
  mut('a failed transaction', (rc) => { rc.status = '0x0'; }, /failed/);
  mut('a receipt for another transaction', (rc) => { rc.transactionHash = '0x' + '3'.repeat(64); }, /another transaction/);
  mut('a transfer of another token', (rc) => { tlog(rc).address = '0x' + '4'.repeat(40); }, /no transfer/);
  mut('two transfers from the payer', (rc) => { rc.logs.push(structuredClone(tlog(rc))); }, /2 transfers/);
  check(`${item.chain} ${item.tx.slice(0, 10)}: no receipt is refused`, !core.checkReceipt(null, e).ok);

  // verifyPayment with a stub RPC: ok with the recorded answers, unreachable when the RPC throws
  const stub = async (m) => (m === 'eth_getTransactionReceipt' ? structuredClone(item.receipt) : m === 'eth_getBlockByNumber' ? item.block : null);
  const v = await core.verifyPayment(stub, e);
  check(`${item.chain} ${item.tx.slice(0, 10)}: verifyPayment says ok, block ${e.block}, with the block time`, v.state === 'ok' && v.block === e.block && /^\d{4}-\d{2}-\d{2}T/.test(v.time || ''), JSON.stringify(v));
  const down = await core.verifyPayment(async () => { throw new Error('offline'); }, e);
  check(`${item.chain} ${item.tx.slice(0, 10)}: an unreachable RPC is "unreachable", not verified`, down.state === 'unreachable');
}
check('the recordings cover both chains', new Set(rec.items.map((i) => i.chain)).size === 2);

/* ---------- the page ---------- */
const scripts = [...html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/g)].map((m) => m[1]);
check('receipts.html loads only same-origin scripts', scripts.length > 0 && scripts.every((s) => /^js\/[a-z-]+\.js$/.test(s)), scripts.join(', '));
check('receipts.html loads js/receipts.js', scripts.includes('js/receipts.js'));
check('receipts.html has no inline script', !/<script\b(?![^>]*\bsrc=)[^>]*>/.test(html.replace(/<script\b[^>]*type="application\/ld\+json"[^>]*>[\s\S]*?<\/script>/g, '')));
// a CSP like the other static pages (red-team 3 of 1.9.0, R-2): scripts from this origin only, no plugins, no <base>, and
// connections only to this origin and the RPCs runs.json names, each one listed on the privacy page (hands-on review 1.9.0
// final, G: *.publicnode.com, which no run uses, is not allowed)
const csp = (/<meta http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html) ?? [])[1] ?? '';
const dir = (n) => (new RegExp(`(?:^|;)\\s*${n}\\s+([^;]*)`).exec(csp) ?? [])[1]?.trim().split(/\s+/) ?? null;
check('receipts.html has a CSP meta tag (red-team 3, R-2)', Boolean(csp));
check('... script-src \'self\' only, no unsafe-inline or eval anywhere; object-src \'none\'; base-uri \'none\'; form-action \'none\'', dir('script-src')?.join(' ') === "'self'" && !/unsafe-inline|unsafe-eval/.test(csp) && dir('object-src')?.join(' ') === "'none'" && dir('base-uri')?.join(' ') === "'none'" && dir('form-action')?.join(' ') === "'none'", csp);
const privacy = fs.readFileSync(path.join(root, 'site', 'privacy.html'), 'utf8');
const listed = [...privacy.matchAll(/<tr><td>[^<]*RPC<br><small>([^<]+)<\/small>/g)].map((m) => m[1].trim());
const connect = dir('connect-src') ?? [];
check('... connect-src allows only \'self\' and RPCs the privacy page lists for the website', listed.length >= 3 && connect.includes("'self'") && connect.every((c) => c === "'self'" || listed.includes(c.replace(/^https:\/\//, ''))), `${connect.join(' ')} | listed: ${listed.join(', ')}`);
const hostOk = (u) => { const h = new URL(u).host; return connect.some((c) => c === `https://${h}` || (c.startsWith('https://*.') && h.endsWith(c.slice('https://*'.length)))); };
const rpcs = Object.values(doc.chains ?? {}).map((c) => c.rpc).filter(Boolean);
check('... and every RPC runs.json names (the page reads each receipt from it), and no other', rpcs.length > 0 && rpcs.every(hostOk) && connect.filter((c) => c !== "'self'").every((c) => rpcs.some((u) => `https://${new URL(u).host}` === c)), `${connect.join(' ')} | runs.json: ${rpcs.join(', ')}`);
check('... fonts from Google Fonts only (as the privacy page says), and no style attribute or <style> element the CSP would block', dir('font-src')?.join(' ') === 'https://fonts.gstatic.com' && (dir('style-src') ?? []).includes('https://fonts.googleapis.com') && !/\sstyle="|<style\b/.test(html));
for (const r of doc.runs) check(`receipts.html has a table for run ${r.id}`, new RegExp(`data-run="${r.id}"[\\s\\S]*?<tbody data-rows>`).test(html));
// red team 1.9.0 pass 3 (R-1): the page makes every visitor's browser call these RPCs as soon as it opens, so the
// privacy policy's table of services the browser contacts names each of them
for (const c of Object.values(doc.chains)) check(`privacy.html names ${new URL(c.rpc).host}, the RPC the receipts page calls for ${c.name}`, new RegExp(`<small>${new URL(c.rpc).host.replace(/\./g, '\\.')}</small></td><td>[^<]*receipts page`).test(privacy));
check('sitemap.xml lists receipts.html', /<loc>https:\/\/leeway\.icu\/receipts\.html<\/loc>/.test(sitemap));
const pageJs = fs.readFileSync(path.join(root, 'site', 'js', 'receipts.js'), 'utf8') + fs.readFileSync(path.join(root, 'site', 'js', 'receipts-core.js'), 'utf8');
check('the page scripts never ask a wallet for anything (no window.ethereum, no signing methods)', !/ethereum|eth_sign|personal_sign|eth_sendTransaction|eth_requestAccounts|signTypedData/.test(pageJs));
const urls = (pageJs.match(/https?:\/\/[^\s'"`)]+/g) || []);
check('the page scripts contain no hard-coded URL (RPCs and explorers come from runs.json)', urls.length === 0, urls.join(', '));

fs.rmSync(tmp, { recursive: true, force: true });
if (failed) { console.error(`\n${failed} receipts page check(s) failed`); process.exit(1); }
console.log('\nall receipts page checks passed');
