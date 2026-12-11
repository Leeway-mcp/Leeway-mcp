// Policy playground (site/playground.html): the browser engine gives the server's decisions.
//   1. site/js/policy-core.js and hosts-core.js are the server's files, policy-data.js is what sync-site generates
//   2. the browser's platform pieces (URL-based domainToASCII, keccak selectors, chain list, PSL) equal the server's
//   3. every template validates to the same canonical form and sha256 in both
//   4. every template case, and a table of variants of each (amounts, times, agents, actions, chains, history), gets the
//      same input, decision, matched rules, reasons, trace and budget figures in both; so do invalid policies (errors)
//   5. the page's model (form -> input, history, share link) round-trips and decides as `policy test` does
//   6. the "Open in playground" links in docs/POLICY.md and the templates README name every template, and only those
//   7. with puppeteer-core (D:\leeway-tmp\shot) and Chrome: the page itself, at desktop and phone width
// The site modules are copied into a temp folder with {"type":"module"} so Node loads the exact bytes the site serves.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL, domainToASCII as nodeDomainToASCII } from 'node:url';

process.env.LEEWAY_CONFIG = 'none';
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');
const siteDir = path.join(root, 'site');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-playground-'));

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { const x = String(extra).replace(/\s*\n\s*/g, ' | ').slice(0, 500); if (!cond || process.env.VERBOSE) console.log(`${cond ? '✓' : '✕'} ${name}${x ? `  · ${x}` : ''}`); if (cond) passed++; else failed++; };
const group = (name) => console.log(`\n${name}`);

const PF = await import('../src/policyfile.js');
const { listTemplates } = await import('../src/policycli.js');
const { CHAINS } = await import('../src/data.js');
const { MAX_CONFIG_BYTES } = await import('../src/configfile.js');
const cfg = await import('../src/config.js');
const hostsSrv = await import('../src/hosts.js');
const { toFunctionSelector: viemSelector } = await import('viem');
const { canonicalJson } = PF;

const MODS = ['policy-browser.js', 'policy-core.js', 'hosts-core.js', 'policy-data.js', 'policy-model.js'];
for (const m of MODS) fs.copyFileSync(path.join(siteDir, 'js', m), path.join(dir, m));
fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
const B = await import(pathToFileURL(path.join(dir, 'policy-browser.js')).href);
const M = await import(pathToFileURL(path.join(dir, 'policy-model.js')).href);
const E = B.engine;

/* 1. the copies */
group('1. site copies');
for (const name of ['policy-core.js', 'hosts-core.js']) {
  const site = fs.readFileSync(path.join(siteDir, 'js', name), 'utf8');
  check(`site/js/${name} is server/src/${name} byte for byte (after the GENERATED line)`, site === `// GENERATED from server/src/${name} by \`npm run sync-site\`. Do not edit here.\n` + fs.readFileSync(path.join(root, 'server', 'src', name), 'utf8'));
}
check('policy-core.js and hosts-core.js import nothing (isomorphic)', ['policy-core.js', 'hosts-core.js'].every((n) => !/^\s*import\s/m.test(fs.readFileSync(path.join(root, 'server', 'src', n), 'utf8'))));
check('policy-browser.js and policy-model.js import only the site modules', ['policy-browser.js', 'policy-model.js', 'policy-playground.js'].every((n) => [...fs.readFileSync(path.join(siteDir, 'js', n), 'utf8').matchAll(/^\s*import\s[^'"]*['"]([^'"]+)['"]/gm)].every((m) => /^\.\/(policy-core|hosts-core|policy-data|policy-browser|policy-model)\.js$/.test(m[1]))));

/* 2. platform pieces */
group('2. platform pieces');
check('chain names: policy-data.js = Object.keys(CHAINS) of src/data.js', JSON.stringify(B.CHAIN_NAMES) === JSON.stringify(Object.keys(CHAINS)), B.CHAIN_NAMES.join(','));
check(`size limit: 64 KB in the browser = MAX_CONFIG_BYTES (${MAX_CONFIG_BYTES})`, /maxBytes: 64 \* 1024/.test(fs.readFileSync(path.join(siteDir, 'js', 'policy-browser.js'), 'utf8')) && MAX_CONFIG_BYTES === 64 * 1024);
const tplNames = listTemplates().map((t) => t.name);
check(`templates: the same ${tplNames.length} as \`policy templates\`, same text`, JSON.stringify(B.TEMPLATES.map((t) => t.name)) === JSON.stringify(tplNames) && listTemplates().every((t, i) => fs.readFileSync(t.policy, 'utf8').replace(/\r\n/g, '\n') === B.TEMPLATES[i].policy), B.TEMPLATES.map((t) => t.name).join(','));
check('Public Suffix List: same version and rule counts', canonicalJson(B.hosts.publicSuffixList()) === canonicalJson(hostsSrv.publicSuffixList()) && hostsSrv.publicSuffixList().version, canonicalJson(B.hosts.publicSuffixList()));
{
  const psl = fs.readFileSync(path.join(root, 'server', 'src', 'public_suffix_list.dat'), 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('//')).map((l) => l.replace(/^!|^\*\./, ''));
  const extra = ['Example.COM', 'bücher.example', 'xn--bcher-kva.example', '1.2.3', '0x10.1', '256.1.1.1', 'a..b', '-a.com', 'a-.com', 'ex_ample.com', 'faß.de', 'ΑΒΓ.gr', 'example.com.', '١٢٣.com', 'xn--a.com', 'a'.repeat(64) + '.com', '...', '1.2.3.4', '0', 'localhost', 'ab--cd.com', 'xn--nxasmq6b', 'mañana.com'];
  const diff = [...psl, ...extra].filter((x) => B.domainToASCII(x) !== nodeDomainToASCII(x));
  check(`domainToASCII: the browser's URL form equals node:url on all ${psl.length} list rules and ${extra.length} edge cases`, diff.length === 0, diff.slice(0, 5).map((x) => `${x}: ${B.domainToASCII(x)} vs ${nodeDomainToASCII(x)}`).join('; '));
}
{
  const inputs = ['API.Example.com', 'api.example.com:443', 'api.example.com.', 'bücher.example', '[2001:DB8::1]:443', '2001:db8::1', '::ffff:1.2.3.4', '64:ff9b::1.2.3.4', '::1', '0xAbC', '0x' + 'a'.repeat(40), '0x' + 'a'.repeat(39), 'kyberswap:base', 'a b.com', 'a/b', '*.example.com', '-bad.com', '1.2.3', '256.1.1.1', '', '  ', 'xn--bcher-kva.example', 'ex_ample.com', 'a..b', '١٢٣.com'];
  const bad = inputs.filter((x) => B.hosts.canonCounterparty(x) !== cfg.canonCounterparty(x) || B.hosts.counterpartyEntryError(x) !== cfg.counterpartyEntryError(x));
  check(`canonCounterparty and counterpartyEntryError agree on ${inputs.length} inputs`, bad.length === 0, bad.join(', '));
  const pats = ['*.example.com', '*.com', '*.github.io', '*.co.uk', '*.s3.amazonaws.com', '*.amazonaws.com', '*.1.2.3.4', '*.localhost', 'api.example.com:8443', '*.api.example.com:8443', 'https://x.com', 'a*.com', '*.example.com.', '*.bücher.example', '*.modal.run', '*.glitch.me', '*.vercel.app', '*.example-weather.com', '', '*.', 'x@y.com'];
  const res = (fn, p) => { try { return fn(p); } catch (e) { return `error: ${e.message}`; } };
  const diffP = pats.filter((p) => res(B.hosts.normSessionMerchant, p) !== res(hostsSrv.normSessionMerchant, p));
  check(`normSessionMerchant agrees on ${pats.length} patterns (wildcards over public suffixes refused alike)`, diffP.length === 0, diffP.join(', '));
  check('… and it does refuse *.com and *.github.io in the browser', /^error: /.test(res(B.hosts.normSessionMerchant, '*.com')) && /public suffix/.test(res(B.hosts.normSessionMerchant, '*.github.io')));
}
{
  const sigs = new Set(['transfer(address,uint256)', 'approve(address,uint256)', 'setApprovalForAll(address,bool)', 'increaseAllowance(address,uint256)', 'permit(address,address,uint256,uint256,uint8,bytes32,bytes32)', 'execute(bytes,bytes[],uint256)', 'f((uint256,address)[],bytes)', 'f(a))', 'x()', 'multicall(bytes[])', 'transferFrom(address,address,uint256)', 'safeTransferFrom(address,address,uint256,bytes)', 'g(uint256[2][],(bool,(bytes32,string)))']);
  const walk = (v) => { if (Array.isArray(v)) v.forEach(walk); else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { if (k === 'method') [x].flat().forEach((s) => typeof s === 'string' && s.includes('(') && sigs.add(s.replace(/\s+/g, ''))); else walk(x); } };
  for (const t of B.TEMPLATES) { walk(JSON.parse(t.policy)); if (t.cases) walk(JSON.parse(t.cases)); }
  for (let i = 0; i < 40; i++) sigs.add(`fn${i}${'x'.repeat(i * 7)}(uint${8 * ((i % 32) + 1)},address${i % 3 ? '[]' : ''})`);
  const bad = [...sigs].filter((s) => B.toFunctionSelector(s) !== viemSelector(s));
  check(`toFunctionSelector: keccak in the browser equals viem on ${sigs.size} signatures (every one in the templates and cases)`, bad.length === 0 && sigs.size > 50, bad.slice(0, 5).join(', '));
  const lens = [0, 1, 55, 135, 136, 137, 271, 272, 273, 1000];
  const { keccak256 } = await import('viem');
  const badK = lens.filter((n) => { const b = new Uint8Array(n).map((_, i) => (i * 31 + 7) & 255); return Buffer.from(B.keccak256(b)).toString('hex') !== keccak256(b).slice(2); });
  check('keccak256 equals viem at every padding boundary (0..1000 bytes)', badK.length === 0, badK.join(','));
}

/* 3. templates validate alike */
group('3. templates');
const docs = {};
for (const t of B.TEMPLATES) {
  const s = PF.parsePolicy(t.policy, 'leeway.policy.json'), b = E.parsePolicy(t.policy, 'leeway.policy.json');
  const { sha256, ...pub } = s.doc ?? {};
  const bsha = await B.sha256Hex(canonicalJson(pub));
  check(`template ${t.name}: valid in both, same canonical form, same sha256 (${(sha256 ?? '').slice(0, 12)}…)`, s.doc && b.doc && canonicalJson(pub) === canonicalJson(b.doc) && bsha === sha256 && canonicalJson(s.warnings) === canonicalJson(b.warnings) && b.doc.sha256 === undefined);
  docs[t.name] = { s: s.doc, b: b.doc };
}

/* 4. decisions */
group('4. decisions: template cases and variants');
const same = (x, y) => canonicalJson(x) === canonicalJson(y);
const outcome = (eng, doc, c) => {
  try {
    const input = eng.fixtureInput(c.input, 'case');
    const history = (c.history ?? []).map((h, k) => eng.fixtureInput(h, `history ${k}`));
    const res = eng.applyRules(doc, input, { base: c.base ?? 'allow', history });
    return { input, res };
  } catch (e) { return { error: e.message }; }
};
let caseCount = 0, variantCount = 0, decisionsSeen = new Set();
const mismatches = [];
const perTemplate = {};
function compare(name, tpl, c, label) {
  const s = outcome(PF, docs[tpl].s, c), b = outcome(E, docs[tpl].b, c);
  if (s.res) decisionsSeen.add(s.res.decision);
  const ok = same(s, b);
  if (!ok) mismatches.push(`${tpl} · ${label}: server ${canonicalJson(s).slice(0, 160)} · browser ${canonicalJson(b).slice(0, 160)}`);
  return ok;
}
const VARIANTS = [
  ['amount 0', (i) => ({ ...i, value_usd: 0 })],
  ['amount x0.5', (i) => ({ ...i, value_usd: i.value_usd / 2 })],
  ['amount x2', (i) => ({ ...i, value_usd: i.value_usd * 2 })],
  ['amount x10', (i) => ({ ...i, value_usd: i.value_usd * 10 })],
  ['amount +0.01', (i) => ({ ...i, value_usd: Number((i.value_usd + 0.01).toFixed(6)) })],
  ['amount 0.11', (i) => ({ ...i, value_usd: 0.11 })],
  ['amount 49.99', (i) => ({ ...i, value_usd: 49.99 })],
  ['amount 50.01', (i) => ({ ...i, value_usd: 50.01 })],
  ['amount 1001', (i) => ({ ...i, value_usd: 1001 })],
  ['time unknown', ({ at, ...i }) => i],
  ['time +12h', (i) => (i.at ? { ...i, at: new Date(Date.parse(i.at) + 12 * 3600000).toISOString() } : i)],
  ['Saturday 14:00Z', (i) => ({ ...i, at: '2026-12-05T14:00:00Z' })],
  ['weekday 23:30Z', (i) => ({ ...i, at: '2026-12-02T23:30:00Z' })],
  ['London spring-forward hour', (i) => ({ ...i, at: '2026-03-29T01:30:00Z' })],
  ['New York fall-back hour', (i) => ({ ...i, at: '2026-11-01T05:30:00Z' })],
  ['US session 15:00Z Wednesday', (i) => ({ ...i, at: '2026-12-02T15:00:00Z' })],
  ['agent unknown', ({ agent, ...i }) => i],
  ['agent _single', (i) => ({ ...i, agent: '_single' })],
  ['agent buyer', (i) => ({ ...i, agent: 'buyer' })],
  ['agent trader', (i) => ({ ...i, agent: 'trader' })],
  ['action unknown', ({ action, protocol, x402_index, ...i }) => i],
  ...PF.ACTIONS.map((a) => [`action ${a}`, ({ protocol, x402_index, ...i }) => ({ ...i, action: a, ...(a === 'x402' && protocol && { protocol }), ...(a === 'x402' && x402_index && { x402_index }) })]),
  ['chain unknown', ({ chain, ...i }) => i],
  ['chain ethereum', (i) => ({ ...i, chain: 'ethereum' })],
  ['chain base-sepolia', (i) => ({ ...i, chain: 'base-sepolia' })],
  ['chain robinhood', (i) => ({ ...i, chain: 'robinhood' })],
  ['counterparty unknown', ({ counterparty, ...i }) => i],
  ['counterparty uppercase host', (i) => ({ ...i, counterparty: 'API.Example-Data.com.' })],
  ['counterparty subdomain', (i) => ({ ...i, counterparty: 'eu.example-weather.com' })],
  ['asset unknown', ({ asset, ...i }) => i],
  ['asset lookalike symbol', (i) => ({ ...i, asset: 'usdc' })],
  ['x402 index unknown', ({ x402_index, ...i }) => i],
  ['x402 index clean', (i) => (i.action === 'x402' ? { ...i, x402_index: { listed: true, pay_to_matches: true, uptime_7d: 0.99, age_days: 400, flags: [] } } : i)],
  ['x402 index flagged', (i) => (i.action === 'x402' ? { ...i, x402_index: { listed: true, pay_to_matches: false, uptime_7d: 0.5, age_days: 2, flags: ['pattern-tool-name'] } } : i)],
  ['protocol mpp', (i) => (i.action === 'x402' ? { ...i, protocol: 'mpp' } : i)],
];
const HISTORIES = [
  ['spent today 2.95 like this one', (i) => [{ ...i, value_usd: 2.95 }]],
  ['spent today 499 like this one', (i) => [{ ...i, value_usd: 499 }]],
  ['a month of daily spends', (i) => Array.from({ length: 30 }, (_, k) => ({ ...i, value_usd: 3.5, ...(i.at && { at: new Date(Date.parse(i.at) - k * 86400000).toISOString() }) }))],
  ['last week, other agent', (i) => [{ ...i, agent: 'research', value_usd: 40, ...(i.at && { at: new Date(Date.parse(i.at) - 3 * 86400000).toISOString() }) }]],
];
for (const t of B.TEMPLATES) {
  const cases = JSON.parse(t.cases).cases ?? JSON.parse(t.cases);
  perTemplate[t.name] = { cases: 0, variants: 0, ok: 0 };
  for (const [n, c] of cases.entries()) {
    caseCount++; perTemplate[t.name].cases++;
    if (compare('case', t.name, c, c.name ?? `#${n}`)) perTemplate[t.name].ok++;
    // the expected decision too: the browser passes the template's own cases
    const r = (() => { try { return E.checkCase(docs[t.name].b, c, c.name ?? `#${n}`); } catch (e) { return { ok: false, error: e.message }; } })();
    if (!r.ok) mismatches.push(`${t.name} · ${c.name}: the browser does not pass the case (${r.error ?? `${r.res.decision} ${r.got}`})`);
    for (const [label, fn] of VARIANTS) {
      variantCount++; perTemplate[t.name].variants++;
      compare('variant', t.name, { ...c, input: fn({ ...c.input }) }, `${c.name} [${label}]`);
    }
    for (const [label, fn] of HISTORIES) {
      variantCount++; perTemplate[t.name].variants++;
      compare('history', t.name, { ...c, history: [...(c.history ?? []), ...fn({ ...c.input })] }, `${c.name} [${label}]`);
    }
    for (const base of ['needs_approval', 'deny']) { variantCount++; compare('base', t.name, { ...c, base }, `${c.name} [base ${base}]`); }
  }
}
for (const [name, p] of Object.entries(perTemplate)) check(`${name}: ${p.cases} cases and ${p.variants} variants decide alike in the browser and on the server`, p.cases >= 4 && p.ok === p.cases);
check(`all ${caseCount} template cases and ${variantCount} variants: same input, decision, rules, reasons, trace and budgets (at least 40 cases, every template)`, mismatches.length === 0 && caseCount >= 40 && Object.keys(perTemplate).length === B.TEMPLATES.length, mismatches.slice(0, 4).join(' || '));
check('the table covers allow, needs_approval and deny', ['allow', 'needs_approval', 'deny'].every((d) => decisionsSeen.has(d)), [...decisionsSeen].join(','));
{
  // budgets: a deterministic budget the playground shows ("left after this payment")
  const tpl = B.TEMPLATES.find((t) => t.name === 'x402-api-consumer');
  if (tpl) {
    const c = { input: { action: 'x402', protocol: 'x402', chain: 'base', counterparty: 'api.example-data.com', agent: '_single', value_usd: 0.08, at: '2026-12-02T15:00:00Z', x402_index: { listed: true, pay_to_matches: true, uptime_7d: 0.99, age_days: 100, flags: [] } }, history: [{ action: 'x402', protocol: 'x402', chain: 'base', counterparty: 'api.example-data.com', value_usd: 2.95, at: '2026-12-02T09:00:00Z' }] };
    const s = outcome(PF, docs[tpl.name].s, c);
    const rows = M.budgetRows(s.res, s.input.valueUsd);
    const day = rows.find((r) => r.rule === 'known-apis' && r.kind === 'day');
    check('budget rows: known-apis has $3/day, $2.95 spent, $0.08 now, over by $0.03 → needs_approval', s.res.decision === 'needs_approval' && day && day.limit === 3 && day.spent === 2.95 && day.left === -0.03, canonicalJson(rows));
  }
}

group('4b. invalid policies: same errors');
{
  const v2 = (rules) => JSON.stringify({ version: 2, rules });
  const broken = [
    ['not JSON', '{ "version": 2, "rules": [ }'],
    ['trailing data', '{"version":2,"rules":[]} x'],
    ['duplicate key', '{"version":2,"version":2,"rules":[]}'],
    ['unknown top-level key', '{"version":2,"rules":[],"rulez":[]}'],
    ['version 3', '{"version":3,"rules":[]}'],
    ['v1 with merchant', JSON.stringify({ version: 1, rules: [{ name: 'a', when: { merchant: 'api.example.com' }, effect: 'deny' }] })],
    ['wildcard over a public suffix', v2([{ name: 'a', when: { counterparty: '*.github.io' }, effect: 'deny' }])],
    ['wildcard over .com', v2([{ name: 'a', when: { merchant: '*.com' }, effect: 'deny' }])],
    ['merchant with a port', v2([{ name: 'a', when: { merchant: 'api.example.com:8443' }, effect: 'deny' }])],
    ['bad method', v2([{ name: 'a', when: { method: 'approve(address' }, effect: 'deny' }])],
    ['bad tz', v2([{ name: 'a', when: { hours: { from: '22:00', to: '07:00' }, tz: 'Mars/Olympus' }, effect: 'deny' }])],
    ['misspelt condition', v2([{ name: 'a', when: { counterpraty: 'x.com' }, effect: 'deny' }])],
    ['symbol-only allow-list', v2([{ name: 'a', when: { asset: { not_in: ['usdc'] } }, effect: 'deny' }])],
    ['unknown chain', v2([{ name: 'a', when: { chain: 'solana' }, effect: 'deny' }])],
    ['budget without amounts', v2([{ name: 'a', when: {}, effect: 'allow', budget: { over: 'deny' } }])],
    ['too large', JSON.stringify({ version: 2, description: 'x'.repeat(70000), rules: [] })],
    ['allow without budget (warning)', v2([{ name: 'a', when: { action: 'x402' }, effect: 'allow' }])],
  ];
  const diffs = broken.filter(([, text]) => { const s = PF.parsePolicy(text), b = E.parsePolicy(text); return !same(s.errors, b.errors) || !same(s.warnings, b.warnings) || Boolean(s.doc) !== Boolean(b.doc); });
  check(`${broken.length} broken or questionable policies: same errors and warnings in both`, diffs.length === 0, diffs.map((d) => d[0]).join(', '));
  check('errors are readable: line and column for JSON, "did you mean" for a typo', /line 1, column \d+/.test(E.parsePolicy(broken[0][1]).errors[0]) && /did you mean "counterparty"/.test(E.parsePolicy(broken[11][1]).errors[0]));
}

/* 5. the page's model */
group('5. page model: form, history, share link');
{
  let n = 0, ok = 0;
  const bad = [];
  for (const t of B.TEMPLATES) {
    const cases = JSON.parse(t.cases).cases ?? JSON.parse(t.cases);
    for (const c of cases) {
      n++;
      const form = M.formFromCase(c);
      let got;
      try { got = M.decide(E, docs[t.name].b, form).res; } catch (e) { got = { error: e.message }; }
      const want = outcome(PF, docs[t.name].s, c).res;
      if (same(got, want)) ok++; else bad.push(`${t.name} · ${c.name}`);
    }
  }
  check(`every template case through the payment form (formFromCase → decide) decides as the server does (${ok}/${n})`, ok === n && n >= 40, bad.slice(0, 5).join('; '));
  const f = { ...M.EMPTY_FORM, index: { ...M.EMPTY_INDEX }, action: 'x402', chain: 'base', amount: '0.05', counterparty: 'api.example-data.com', agent: '_single', at: '2026-12-02T15:00:00Z', protocol: 'x402', slippage: '30', contract: '0x' + '1'.repeat(40), spentToday: '2.96' };
  const input = M.formInput(f);
  check('formInput: x402 fields kept, swap and contract fields dropped for an x402 payment, empty fields left out (unknown)', input.action === 'x402' && input.value_usd === 0.05 && input.protocol === 'x402' && !('slippage_bps' in input) && !('contract' in input) && !('asset' in input) && !('x402_index' in input));
  const hist = M.formHistory(f, input, B.parseStrictJson);
  check('formHistory: "spent today" is one earlier payment like this one, at the same time', hist.length === 1 && hist[0].value_usd === 2.96 && hist[0].at === f.at && hist[0].counterparty === f.counterparty);
  const throwsMsg = (fn) => { try { fn(); return ''; } catch (e) { return e.message; } };
  check('formInput: readable errors for a missing amount, a non-number and a time without a zone', /Amount/.test(throwsMsg(() => M.formInput({ ...f, amount: '' }))) && /number/.test(throwsMsg(() => M.formInput({ ...f, amount: 'ten' }))) && /zone/.test(throwsMsg(() => M.formInput({ ...f, at: '2026-12-02 15:00' }))));
  check('formHistory: a broken history list names the line', /line 1, column/.test(throwsMsg(() => M.formHistory({ ...f, history: '[{"value_usd": }]' }, input, B.parseStrictJson))));
  check('x402 flags: empty is unknown, "none" is a known empty list', !('flags' in M.formInput({ ...f, index: { ...M.EMPTY_INDEX, known: true } }).x402_index) && JSON.stringify(M.formInput({ ...f, index: { ...M.EMPTY_INDEX, known: true, flags: 'none' } }).x402_index.flags) === '[]');
  const tpl = B.TEMPLATES.find((t) => t.name === 'x402-api-consumer') ?? B.TEMPLATES[0];
  const frag = await M.encodeShare(tpl.policy, f);
  const back = await M.decodeShare(`#${frag}`);
  check(`share link: policy and form round-trip through the fragment (${frag.length} characters, ${frag.startsWith('p=z.') ? 'compressed' : 'plain'})`, back && back.policy === tpl.policy && same(back.form, f) && /^p=[zj]\.[A-Za-z0-9_-]+$/.test(frag));
  const rej = async (h) => { try { await M.decodeShare(h); return ''; } catch (e) { return e.message; } };
  check('share link: damaged or foreign fragments are refused with a reason, others ignored', /damaged/.test(await rej('#p=z.AAAA')) && /damaged|not a policy playground/.test(await rej(`#p=j.${Buffer.from('{"v":2}').toString('base64url')}`)) && (await M.decodeShare('#top')) === null);
  {
    // red team AF-5: a link under the 300,000-character cap that inflates far past what a policy needs: decompression is
    // read chunk by chunk and stops past 1 MB, so neither the time nor the memory follows the inflated size
    const bomb = `#p=z.${zlib.deflateRawSync(Buffer.concat([Buffer.from('{"v":1,"form":{},"policy":"'), Buffer.alloc(24 * 1024 * 1024, 0x20), Buffer.from('"}')]), { level: 9 }).toString('base64url')}`;
    global.gc?.();
    const heap0 = process.memoryUsage().heapUsed, t0 = Date.now();
    const why = await rej(bomb);
    const took = Date.now() - t0, grew = process.memoryUsage().heapUsed - heap0;
    check(`share link: a link that inflates to 24 MB (${bomb.length} characters) is refused once it passes 1 MB (${took} ms, heap +${Math.round(grew / 1e6)} MB)`, M.MAX_SHARE_BYTES === 1024 * 1024 && /too large once decompressed/.test(why) && took < 3000 && grew < 64e6, why);
    // a shared policy over the 64 KB a policy file may have is refused by decodeShare, before the page puts it in the editor
    const big = (n) => JSON.stringify({ version: 2, description: 'x'.repeat(n), rules: [{ name: 'a', when: { action: 'swap' }, effect: 'deny' }] });
    const over = big(64 * 1024), under = big(60 * 1024);
    const overWhy = await rej(`#${await M.encodeShare(over, f)}`);
    const underBack = await M.decodeShare(`#${await M.encodeShare(under, f)}`);
    check('share link: a policy over 64 KB is refused with the reason, one under it opens', M.MAX_SHARED_POLICY === 64 * 1024 && M.MAX_SHARED_POLICY === MAX_CONFIG_BYTES && /above the 64 KB/.test(overWhy) && underBack?.policy === under, overWhy);
    const wide = '{"d":"' + 'é'.repeat(40 * 1024) + '"}'; // 40k characters, 80 KB in UTF-8
    check('share link: the 64 KB is counted in UTF-8 bytes, not characters', wide.length < 64 * 1024 && /above the 64 KB/.test(await rej(`#${await M.encodeShare(wide, f)}`)));
  }
  check('usd(): the engine\'s money format, negatives too', M.usd(2) === '$2' && M.usd(1.2) === '$1.20' && M.usd(0.005) === '$0.005' && M.usd(-0.03) === '-$0.03');
  check('template link: #t=<name>[&c=<n>] parses, anything else is not one', same(M.parseTemplateLink('#t=dex-trader'), { template: 'dex-trader', case: null }) && same(M.parseTemplateLink('t=night-mode&c=3'), { template: 'night-mode', case: 3 }) && ['#t=', '#t=Dex', '#t=a/b', '#t=x&c=-1', '#p=z.AAAA', '#t=x&c=1&y=2', ''].every((h) => M.parseTemplateLink(h) === null) && M.templateLink('dex-trader') === 'https://leeway.icu/playground.html#t=dex-trader' && M.templateLink('dex-trader', 2) === 'https://leeway.icu/playground.html#t=dex-trader&c=2');
  {
    let ok = true;
    const firsts = [];
    for (const t of B.TEMPLATES) {
      const cases = JSON.parse(t.cases).cases ?? JSON.parse(t.cases);
      const order = M.exampleOrder(cases);
      const ds = order.slice(0, 3).map((i) => cases[i].expect?.decision);
      const kinds = new Set(cases.map((c) => c.expect?.decision));
      ok &&= order.length === cases.length && new Set(order).size === cases.length && new Set(ds).size === Math.min(3, kinds.size);
      firsts.push(`${t.name}:${ds.join('/')}`);
    }
    check('"Try an example" order: every case once, the first presses show different decisions', ok, firsts.slice(0, 3).join(' '));
  }
}

/* 6. deep links in the docs */
group('6. "Open in playground" links in the docs');
for (const rel of ['docs/POLICY.md', 'examples/policies/templates/README.md']) {
  const text = fs.readFileSync(path.join(root, rel), 'utf8');
  const links = [...text.matchAll(/https:\/\/leeway\.icu\/playground\.html(#[^)\s]*)/g)].map((m) => m[1]);
  const named = links.map((h) => M.parseTemplateLink(h)?.template ?? `(not a template link: ${h})`);
  const want = B.TEMPLATES.map((t) => t.name);
  check(`${rel}: one "Open in playground" link per template (${links.length}), each a template link the page opens`, same([...named].sort(), [...want].sort()), named.filter((n) => !want.includes(n)).join(', '));
}

/* 7. the page in Chrome */
group('7. the page in a browser');
const html = fs.readFileSync(path.join(siteDir, 'playground.html'), 'utf8');
const pageJs = fs.readFileSync(path.join(siteDir, 'js', 'policy-playground.js'), 'utf8');
// connect-src 'self': the engine makes no requests; the opt-in pageview and the feedback form (site ops) go to /api on this site
check('playground.html: CSP allows scripts from self only and no other origin (connect-src \'self\')', /script-src 'self';/.test(html) && /connect-src 'self';/.test(html));
// red team AK-4: the page claims no outside request: nothing loaded from another origin (fonts are self-hosted, as on
// try.html), and the CSP allows fonts and styles from this site only
const ppCss = fs.readFileSync(path.join(siteDir, 'playground.css'), 'utf8');
const loads = [...html.matchAll(/<(link|script|img|iframe|source|video|audio)\b[^>]*>/gi)].map((m) => m[0]).filter((t) => !/rel="canonical"/.test(t)).flatMap((t) => [...t.matchAll(/\b(?:href|src|srcset)="([^"]+)"/g)].map((m) => m[1])).filter((u) => /^(https?:)?\/\//i.test(u));
const cssLoads = [...ppCss.matchAll(/(?:@import\s+(?:url\()?|url\()\s*["']?([^"')\s]+)/g)].map((m) => m[1]).filter((u) => /^(https?:)?\/\//i.test(u));
const fontUrls = [...ppCss.matchAll(/url\("(assets\/fonts\/[^"]+)"\)/g)].map((m) => m[1]);
check('playground.html: no request to another origin (no outside link, script or image; playground.css loads nothing from outside)', !loads.length && !cssLoads.length && !/googleapis|gstatic/.test(html + ppCss), [...loads, ...cssLoads].join(' '));
check('playground.html: CSP takes fonts and styles from this site only (font-src \'self\', no Google Fonts)', /font-src 'self';/.test(html) && !/(style|font)-src[^;]*https?:/.test(html));
check('playground.css: the three self-hosted fonts exist in site/assets/fonts', fontUrls.length === 3 && fontUrls.every((u) => fs.existsSync(path.join(siteDir, u))), fontUrls.join(', '));
check('playground.html has every element policy-playground.js uses', [...pageJs.matchAll(/\$\('([a-zA-Z0-9-]+)'\)/g)].map((m) => m[1]).filter((id) => !id.includes('${')).every((id) => html.includes(`id="${id}"`)));
check('playground.html states what it does not model (environment, ledger, approvals, simulation)', /does not model/.test(html) && /ledger/i.test(html) && /approval/i.test(html) && /simulat/i.test(html) && /not compliance or legal advice/.test(html));
check('the page writes user text with textContent only (innerHTML only for the escaped highlight)', (pageJs.match(/innerHTML/g) ?? []).length === 1 && /hl\.innerHTML = html/.test(pageJs));
let puppeteer = null;
try { puppeteer = createRequire('D:/leeway-tmp/shot/package.json')('puppeteer-core'); } catch { puppeteer = null; }
const chrome = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'].find((p) => fs.existsSync(p));
if (!puppeteer || !chrome) console.log('  (no puppeteer-core or Chrome: browser run skipped; the model and engine were checked in Node above)');
else {
  const types = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2' };
  const srv = http.createServer((q, r) => {
    const p = decodeURIComponent(q.url.split('?')[0].split('#')[0]);
    const f = path.join(siteDir, p);
    if (!f.startsWith(path.normalize(siteDir)) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { r.writeHead(404); r.end(); return; }
    r.writeHead(200, { 'content-type': types[path.extname(f)] ?? 'application/octet-stream' }); r.end(fs.readFileSync(f));
  });
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
  const port = srv.address().port, origin = `http://127.0.0.1:${port}`;
  let browser = null;
  try { browser = await puppeteer.launch({ executablePath: chrome, headless: true, args: ['--no-first-run', '--no-sandbox', '--disable-gpu'], timeout: 60000 }); } catch (e) { console.log(`  (Chrome did not start: ${String(e.message).split('\n')[0]}; browser run skipped)`); }
  if (browser) {
    try {
      const page = await browser.newPage();
      await page.setViewport({ width: 1366, height: 900 });
      const requests = [], errors = [];
      page.on('request', (rq) => requests.push(rq.url()));
      page.on('pageerror', (e) => errors.push(e.message));
      page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
      page.on('dialog', (d) => d.accept());
      await page.goto(`${origin}/playground.html`, { waitUntil: 'networkidle2', timeout: 45000 });
      await page.waitForSelector('body[data-ready="1"]', { timeout: 20000 });
      const opts = await page.$$eval('#tpl option', (o) => o.map((x) => x.value).filter(Boolean));
      check(`browser: the template menu lists the ${B.TEMPLATES.length} shipped templates`, same(opts, B.TEMPLATES.map((t) => t.name)), opts.join(','));
      check('browser: the default template is valid on load', /Valid/.test(await page.$eval('#vstatus', (e) => e.textContent)));
      const read = () => page.$eval('#badge', (e) => e.textContent);
      // a case from each template, picked through the menus, against the server's decision
      let agree = 0, tried = 0;
      const notes = [];
      for (const t of B.TEMPLATES) {
        const cases = JSON.parse(t.cases).cases ?? JSON.parse(t.cases);
        await page.select('#tpl', t.name);
        for (const k of [0, Math.floor(cases.length / 2), cases.length - 1]) {
          await page.select('#example', String(k));
          const got = await read();
          const want = outcome(PF, docs[t.name].s, cases[k]).res.decision;
          tried++;
          if (got === want) agree++; else notes.push(`${t.name} #${k}: page ${got}, server ${want}`);
        }
      }
      check(`browser: ${tried} cases picked from the menus (3 per template) show the server's decision`, agree === tried && tried >= 30, notes.slice(0, 4).join('; '));
      await page.select('#tpl', 'x402-api-consumer');
      await page.click('#runCases');
      const casesNote = await page.$eval('#casesNote', (e) => e.textContent);
      const nCases = (JSON.parse(B.TEMPLATES.find((t) => t.name === 'x402-api-consumer').cases).cases ?? []).length;
      check('browser: "Run against this policy" passes every case of the template', new RegExp(`${nCases} of ${nCases} cases pass`).test(casesNote), casesNote);
      // a payment typed into the form, with "spent today", and the budget table
      await page.evaluate(() => { const set = (id, v) => { const e = document.getElementById(id); e.value = v; }; set('f-action', 'x402'); document.getElementById('f-action').dispatchEvent(new Event('change', { bubbles: true })); set('f-amount', '0.08'); set('f-counterparty', 'api.example-data.com'); set('f-agent', '_single'); set('f-chain', 'base'); set('f-at', '2026-12-02T15:00:00Z'); set('f-protocol', 'x402'); set('f-spentToday', '2.95'); set('f-history', ''); set('f-base', 'allow'); document.getElementById('ix-known').checked = true; document.getElementById('ix-known').dispatchEvent(new Event('change', { bubbles: true })); set('ix-listed', 'true'); set('ix-pay_to_matches', 'true'); set('ix-uptime_7d', '0.99'); set('ix-age_days', '100'); set('ix-flags', 'none'); });
      await page.click('#check');
      const typed = await page.evaluate(() => ({ badge: document.getElementById('badge').textContent, reasons: document.getElementById('reasons').textContent, budgets: document.getElementById('budgets').textContent }));
      check('browser: a typed payment over the daily budget ($2.95 spent today + $0.08 of $3) needs approval, with the reason and "over by $0.03"', typed.badge === 'needs_approval' && /above its daily budget \(\$2\.95 spent today \+ \$0\.08 of \$3\)/.test(typed.reasons) && /over by \$0\.03/.test(typed.budgets), JSON.stringify(typed).slice(0, 300));
      // share link: open it in a fresh page, same policy, form and decision
      await page.click('#share');
      await page.waitForFunction(() => location.hash.startsWith('#p='), { timeout: 5000 });
      const url = await page.evaluate(() => location.href);
      const page2 = await browser.newPage();
      page2.on('pageerror', (e) => errors.push(e.message));
      page2.on('request', (rq) => requests.push(rq.url()));
      await page2.goto(url, { waitUntil: 'networkidle2', timeout: 45000 });
      await page2.waitForSelector('body[data-ready="1"]', { timeout: 20000 });
      const shared = await page2.evaluate(() => ({ badge: document.getElementById('badge').textContent, amount: document.getElementById('f-amount').value, spent: document.getElementById('f-spentToday').value, tpl: document.getElementById('tpl').value }));
      check('browser: the share link reopens with the same policy, payment and decision', shared.badge === 'needs_approval' && shared.amount === '0.08' && shared.spent === '2.95' && shared.tpl === 'x402-api-consumer', JSON.stringify(shared));
      await page2.close();
      // a docs deep link (#t=<template>) opens that template with its opening case, checked
      const page3 = await browser.newPage();
      page3.on('pageerror', (e) => errors.push(e.message));
      page3.on('request', (rq) => requests.push(rq.url()));
      await page3.setViewport({ width: 1440, height: 900 });
      await page3.goto(`${origin}/playground.html#t=dex-trader`, { waitUntil: 'networkidle2', timeout: 45000 });
      await page3.waitForSelector('body[data-ready="1"]', { timeout: 20000 });
      const dex = B.TEMPLATES.find((t) => t.name === 'dex-trader');
      const dexCases = JSON.parse(dex.cases).cases ?? JSON.parse(dex.cases);
      const deep = await page3.evaluate(() => ({ tpl: document.getElementById('tpl').value, ex: document.getElementById('example').value, badge: document.getElementById('badge').textContent, valid: document.getElementById('vstatus').textContent }));
      const deepWant = dexCases[Number(deep.ex)] && outcome(PF, docs['dex-trader'].s, dexCases[Number(deep.ex)]).res.decision;
      check('browser: a docs link (#t=dex-trader) opens that template with one of its cases, checked, with the server\'s decision', deep.tpl === 'dex-trader' && /Valid/.test(deep.valid) && deep.ex !== '' && deep.badge === deepWant, JSON.stringify(deep));
      // "Try an example": the next case of the template, checked; the decision is announced and the panel is in view
      const tries = [];
      for (let k = 0; k < 3; k++) {
        await page3.click('#tryExample');
        await page3.waitForFunction(() => document.getElementById('tryNote').textContent.startsWith('Example'), { timeout: 5000 });
        await new Promise((r) => setTimeout(r, 700));
        tries.push(await page3.evaluate(() => {
          const res = document.getElementById('result'), box = res.getBoundingClientRect(), ed = document.querySelector('.pp-editor').getBoundingClientRect();
          return { ex: document.getElementById('example').value, badge: document.getElementById('badge').textContent, state: res.dataset.decision, said: document.getElementById('announce').textContent, top: box.top, bottom: box.bottom, vh: innerHeight, edTop: ed.top, edBottom: ed.bottom };
        }));
      }
      const tryOk = tries.every((t) => t.badge === outcome(PF, docs['dex-trader'].s, dexCases[Number(t.ex)]).res.decision && t.state === t.badge && t.said.startsWith(`Decision: ${t.badge}.`));
      check('browser: "Try an example" loads cases from cases.json, checks them, announces the decision (aria-live) and colours the panel', tryOk && new Set(tries.map((t) => t.ex)).size === 3 && new Set(tries.map((t) => t.badge)).size >= 2, JSON.stringify(tries.map((t) => [t.ex, t.badge, t.said.slice(0, 40)])));
      const last = tries[tries.length - 1];
      check('browser: at 1440x900 the decision is in view after "Try an example" and the editor stays beside it (sticky, within the window)', last.top >= 76 && last.top < last.vh - 120 && Math.abs(last.edTop - 90) <= 2 && last.edBottom <= last.vh, JSON.stringify(last));
      const unlabelled = await page3.evaluate(() => [...document.querySelectorAll('main input, main select, main textarea')].filter((e) => !(e.labels?.length || e.getAttribute('aria-label') || e.getAttribute('aria-labelledby'))).map((e) => e.id));
      check('browser: every input, select and textarea has a label', unlabelled.length === 0, unlabelled.join(', '));
      await page3.goto('about:blank');
      await page3.goto(`${origin}/playground.html#t=no-such-template`, { waitUntil: 'networkidle2', timeout: 45000 });
      await page3.waitForSelector('body[data-ready="1"]', { timeout: 20000 });
      const noTpl = await page3.evaluate(() => ({ note: document.getElementById('shareNote').textContent, tpl: document.getElementById('tpl').value }));
      check('browser: a link to a template the page does not have says so and opens the default template', /does not have \("no-such-template"\)/.test(noTpl.note) && noTpl.tpl === 'x402-api-consumer', JSON.stringify(noTpl));
      // red team AF-6: a link opened while the page holds edited text asks first; "Cancel" keeps the edits
      {
        const page4 = await browser.newPage();
        page4.on('pageerror', (e) => errors.push(e.message));
        page4.on('request', (rq) => requests.push(rq.url()));
        let answer = false;
        const asked = [];
        page4.on('dialog', (d) => { asked.push(d.message()); if (answer) d.accept(); else d.dismiss(); });
        await page4.goto(`${origin}/playground.html`, { waitUntil: 'networkidle2', timeout: 45000 });
        await page4.waitForSelector('body[data-ready="1"]', { timeout: 20000 });
        const mine = '{\n  "version": 2,\n  "rules": [ { "name": "mine", "when": { "action": "swap" }, "effect": "deny" } ]\n}';
        await page4.evaluate((t) => { const e = document.getElementById('policy'); e.value = t; e.dispatchEvent(new Event('input', { bubbles: true })); }, mine);
        const hashTo = async (h) => { await page4.evaluate((x) => { location.hash = x; }, h); await new Promise((r) => setTimeout(r, 600)); };
        await hashTo('#t=dex-trader');
        const kept = await page4.evaluate(() => ({ text: document.getElementById('policy').value, note: document.getElementById('shareNote').textContent }));
        const shareFrag = await M.encodeShare(B.TEMPLATES.find((t) => t.name === 'night-mode').policy, { ...M.EMPTY_FORM, index: { ...M.EMPTY_INDEX } });
        await hashTo(`#${shareFrag}`);
        const kept2 = await page4.evaluate(() => document.getElementById('policy').value);
        check('browser: a template or share link opened over edited text asks first, and "Cancel" keeps the edits', asked.length === 2 && asked.every((m) => /replaces the policy in the editor/.test(m)) && kept.text === mine && /not opened/.test(kept.note) && kept2 === mine, JSON.stringify({ asked, note: kept.note }));
        answer = true;
        await hashTo('#t=dex-trader');
        const replaced = await page4.evaluate(() => ({ tpl: document.getElementById('tpl').value, same: document.getElementById('policy').value }));
        asked.length = 0;
        await hashTo('#t=night-mode'); // the editor holds a template now (no edits): no question
        const noAsk = await page4.evaluate(() => document.getElementById('tpl').value);
        check('browser: "OK" opens the link; a link over an unedited template opens without asking', replaced.tpl === 'dex-trader' && replaced.same === B.TEMPLATES.find((t) => t.name === 'dex-trader').policy && noAsk === 'night-mode' && asked.length === 0, JSON.stringify({ replaced: replaced.tpl, noAsk, asked }));
        // a link that inflates past 1 MB is refused on the page with the reason, and the page keeps working
        const bombUrl = `${origin}/playground.html#p=z.${zlib.deflateRawSync(Buffer.concat([Buffer.from('{"v":1,"form":{},"policy":"'), Buffer.alloc(16 * 1024 * 1024, 0x20), Buffer.from('"}')]), { level: 9 }).toString('base64url')}`;
        await page4.goto('about:blank');
        await page4.goto(bombUrl, { waitUntil: 'networkidle2', timeout: 45000 });
        await page4.waitForSelector('body[data-ready="1"]', { timeout: 20000 });
        const bombed = await page4.evaluate(() => ({ note: document.getElementById('shareNote').textContent, tpl: document.getElementById('tpl').value, valid: document.getElementById('vstatus').textContent }));
        check('browser: a share link that inflates past 1 MB is refused with the reason and the default template opens', /too large once decompressed/.test(bombed.note) && bombed.tpl === 'x402-api-consumer' && /Valid/.test(bombed.valid), JSON.stringify(bombed));
        await page4.close();
      }
      await page3.setViewport({ width: 1024, height: 768 });
      await page3.goto(`${origin}/playground.html`, { waitUntil: 'networkidle2', timeout: 45000 });
      await page3.waitForSelector('body[data-ready="1"]', { timeout: 20000 });
      const w1024 = await page3.evaluate(() => document.documentElement.scrollWidth);
      check('browser: no horizontal scrolling at 1024 px', w1024 <= 1024, String(w1024));
      await page3.close();
      // validation errors: broken JSON and a schema error
      await page.evaluate(() => { const e = document.getElementById('policy'); e.value = '{\n  "version": 2,\n  "rules": [ { "name": "a", "when": { "merchant": "*.github.io" }, "effect": "deny" } ]\n}'; e.dispatchEvent(new Event('input', { bubbles: true })); });
      await page.waitForFunction(() => /Invalid/.test(document.getElementById('vstatus').textContent), { timeout: 5000 });
      const schemaErr = await page.$eval('#verrors', (e) => e.textContent);
      check('browser: a wildcard over a public suffix is refused with the reason', /public suffix/.test(schemaErr), schemaErr.slice(0, 200));
      await page.evaluate(() => { const e = document.getElementById('policy'); e.value = '{\n  "version": 2,\n  "rules": [\n    { "name": "a", }\n  ]\n}'; e.dispatchEvent(new Event('input', { bubbles: true })); });
      await page.waitForFunction(() => /line 4/.test(document.getElementById('verrors').textContent), { timeout: 5000 });
      const syn = await page.evaluate(() => ({ err: document.getElementById('verrors').textContent, marked: Boolean(document.querySelector('#hl .err')), badge: document.getElementById('badge').textContent }));
      check('browser: a JSON syntax error names line and column, marks the line, and gives no decision', /line 4, column/.test(syn.err) && syn.marked && syn.badge === 'no decision', JSON.stringify(syn));
      await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
      await page.goto(`${origin}/playground.html`, { waitUntil: 'networkidle2', timeout: 45000 });
      await page.waitForSelector('body[data-ready="1"]', { timeout: 20000 });
      await page.click('#check');
      const width = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, bw: document.body.scrollWidth }));
      check('browser: no horizontal scrolling at 390 px', width.sw <= 390 && width.bw <= 390, JSON.stringify(width));
      await page.click('#tryExample');
      await new Promise((r) => setTimeout(r, 700));
      const phone = await page.evaluate(() => { const b = document.getElementById('result').getBoundingClientRect(); return { top: b.top, vh: innerHeight, sw: document.documentElement.scrollWidth, badge: document.getElementById('badge').textContent }; });
      check('browser: at 390 px "Try an example" scrolls the decision into view, still without horizontal scrolling', phone.top >= 0 && phone.top < phone.vh - 100 && phone.sw <= 390 && ['allow', 'needs_approval', 'deny'].includes(phone.badge), JSON.stringify(phone));
      const outside = requests.filter((u) => !u.startsWith(`${origin}/`));
      check('browser: no request left 127.0.0.1 (fonts included), no page errors', outside.length === 0 && errors.length === 0, `${errors.join('; ')} ${outside.join(' ')}`);
      await page.close();
    } finally { await browser.close(); }
  }
  srv.close();
}

fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} policy playground check(s) FAILED (${passed} passed)` : `\nall ${passed} policy playground checks passed (${caseCount} template cases and ${variantCount} variants compared)`);
process.exit(failed ? 1 : 0);
