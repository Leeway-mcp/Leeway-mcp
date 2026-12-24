// The Policy Builder's model (model.js): the setup and what a shared link may put in it (untrusted input), the
// exports (env, env file, policy file, commands), the share token, the sample cards and their timing, the timeline.
// Offline, no engine.
import {
  DECK, CARD, PRESETS, FIELD, FIELDS, DEFAULT_POLICY_PATH, SHARE_PREFIX, SHARE_BASE, STEP_MS, MAX_ACTIONS, WORLD,
  defaultSetup, presetSetup, normalizeSetup, valueOf, setField, setPart, homeChain, envOf, policyDocOf, policyTextOf,
  mcpConfigOf, mcpConfigText, envFileText, parseEnvFile, commandsOf, shareToken, shareLink, readShareToken,
  cardActions, actionsOf, customAction, cardHint, describeAction, fmt, clock, tally, timelineOf, toolFor, historyOf,
} from '../model.js';
import { PINNED_ASSET, CHAINS } from '../fields.js';
import { HOUR_MS, MIN_MS } from '../driver.js';

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${String(extra).slice(0, 800)}` : ''}`); if (cond) passed++; else failed++; };
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const b64 = (o) => SHARE_PREFIX + Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)).toString('base64url');

// the setup
const d = defaultSetup();
check("defaults: nothing set, no policy file, no sessions", eq(d.env, {}) && d.chains === null && d.assets === null && d.ceiling === null && d.sessions.length === 0 && !d.team && d.policyPath === DEFAULT_POLICY_PATH);
check('defaults: nothing to export but the version-pinned server', eq(envOf(d), {}) && policyDocOf(d) === null && policyTextOf(d) === '');
check('valueOf: the default when unset, typed', valueOf(d, 'LEEWAY_PER_TX_LIMIT_USD') === 25 && valueOf(d, 'LEEWAY_REQUIRE_APPROVAL') === true && valueOf(d, 'LEEWAY_NEW_RECIPIENT') === 'off' && valueOf(d, 'LEEWAY_MICRO_DAILY_USD') === null);
let s = setField(d, 'LEEWAY_PER_TX_LIMIT_USD', ' 12 ');
check('setField: trims, stores a string, drops the preset mark', s.env.LEEWAY_PER_TX_LIMIT_USD === '12' && valueOf(s, 'LEEWAY_PER_TX_LIMIT_USD') === 12 && s.preset === null && d.env.LEEWAY_PER_TX_LIMIT_USD === undefined);
check("setField: '' or null unsets", setField(s, 'LEEWAY_PER_TX_LIMIT_USD', '').env.LEEWAY_PER_TX_LIMIT_USD === undefined && setField(s, 'LEEWAY_PER_TX_LIMIT_USD', null).env.LEEWAY_PER_TX_LIMIT_USD === undefined);
check('setField: a switch at its default is unset; off is written as false', setField(d, 'LEEWAY_REQUIRE_APPROVAL', true).env.LEEWAY_REQUIRE_APPROVAL === undefined && setField(d, 'LEEWAY_REQUIRE_APPROVAL', false).env.LEEWAY_REQUIRE_APPROVAL === 'false');
check("setField: a flag is written as 1 (profiles.js reads 1, on, true)", setField(d, 'LEEWAY_AGENT_SELF_STOP', true).env.LEEWAY_AGENT_SELF_STOP === '1' && setField(d, 'LEEWAY_AGENT_SELF_STOP', false).env.LEEWAY_AGENT_SELF_STOP === undefined);
check('setField: an unknown key changes nothing', setField(d, 'LEEWAY_OWNER_PUBKEY', 'x') === d && setField(d, 'PATH', 'x') === d);
check('presets: each is a fresh copy', presetSetup('shopping') !== presetSetup('shopping') && presetSetup('shopping').sessions !== PRESETS.find((p) => p.id === 'shopping').sessions);
check('an unknown preset is the defaults', eq(presetSetup('nope'), defaultSetup()) && eq(presetSetup('__proto__'), defaultSetup()));

// untrusted input (a shared link, the session store)
const evil = normalizeSetup({
  preset: 'constructor', env: { LEEWAY_PER_TX_LIMIT_USD: 7, LEEWAY_OWNER_PUBKEY: 'attacker', LEEWAY_EXECUTION_CHAINS: 'base', LEEWAY_ALLOWLIST: 'a.example\nLEEWAY_X=1', LEEWAY_DENYLIST: { toString: () => 'x' }, LEEWAY_DAILY_LIMIT_USD: 'x'.repeat(3000), LEEWAY_HARD_CAP_USD: '   ' },
  chains: ['base', 'base', 'mars', 7], assets: ['usdc', 'gold'], ceiling: -5, team: 'yes',
  sessions: [{ merchant: 'Shop.Example', budgetUsd: '10', perPaymentUsd: 2, hours: 1, maxPayments: 3 }, { merchant: 'not a host', budgetUsd: 1, perPaymentUsd: 1, hours: 1 }, { merchant: 'a.example', budgetUsd: 0, perPaymentUsd: 1, hours: 1 }, { merchant: 'b.example', budgetUsd: 1, perPaymentUsd: 1, hours: 9999 }, null, 'x', { merchant: 'c.example', budgetUsd: 1, perPaymentUsd: 1, hours: 1, maxPayments: 1.5 }],
  policyPath: 'C:\\agents\\leeway.policy.json',
});
check('untrusted: only known LEEWAY_* settings, one line, not too long', eq(Object.keys(evil.env).sort(), ['LEEWAY_EXECUTION_CHAINS', 'LEEWAY_PER_TX_LIMIT_USD']) && evil.env.LEEWAY_PER_TX_LIMIT_USD === '7', JSON.stringify(evil.env));
check('untrusted: an unknown preset is dropped', evil.preset === null);
check('untrusted: only known chains and assets, once each', eq(evil.chains, ['base']) && eq(evil.assets, ['usdc']));
check('untrusted: a ceiling must be positive; team only as true', evil.ceiling === null && evil.team === false);
check('untrusted: sessions need a host and positive caps (hours up to 720); an odd max-payments is dropped', eq(evil.sessions, [{ merchant: 'shop.example', budgetUsd: 10, perPaymentUsd: 2, hours: 1, maxPayments: 3 }, { merchant: 'c.example', budgetUsd: 1, perPaymentUsd: 1, hours: 1 }]), JSON.stringify(evil.sessions));
check('untrusted: the policy path is kept when it is one line', evil.policyPath === 'C:\\agents\\leeway.policy.json' && normalizeSetup({ policyPath: 'a\nb' }).policyPath === DEFAULT_POLICY_PATH);
check('untrusted: anything that is not an object is the defaults', [null, 7, 'x', undefined].every((x) => eq(normalizeSetup(x), defaultSetup())));
check('untrusted: at most four sessions', normalizeSetup({ sessions: Array.from({ length: 9 }, (_, i) => ({ merchant: `m${i}.example`, budgetUsd: 1, perPaymentUsd: 1, hours: 1 })) }).sessions.length === 4);
check('empty chain or asset lists mean no rule', normalizeSetup({ chains: [], assets: ['gold'] }).chains === null && normalizeSetup({ assets: ['gold'] }).assets === null);

// the home chain of the sample actions
check('home chain: the first signing chain (default Base Sepolia)', homeChain(d) === 'base-sepolia' && homeChain(setField(d, 'LEEWAY_EXECUTION_CHAINS', 'base,arbitrum')) === 'base');
check('home chain: one the policy file allows', homeChain(setPart(setField(d, 'LEEWAY_EXECUTION_CHAINS', 'base,arbitrum'), 'chains', ['arbitrum'])) === 'arbitrum');

// exports
s = setPart(setPart(setPart(setField(setField(presetSetup('team'), 'LEEWAY_MAX_TX_PER_HOUR', '9'), 'LEEWAY_PROFILE', 'payments'), 'assets', ['usdc', 'native']), 'policyPath', '/srv/my agent/leeway.policy.json'), 'sessions', [{ merchant: 'shop.example', budgetUsd: 30, perPaymentUsd: 15, hours: 4, maxPayments: 5 }]);
const env = envOf(s);
check("envOf: in the builder's order, only what is set, then LEEWAY_POLICY_FILE", eq(Object.keys(env), [...FIELDS.map((f) => f.key).filter((k) => k in s.env), 'LEEWAY_POLICY_FILE']) && env.LEEWAY_POLICY_FILE === '/srv/my agent/leeway.policy.json');
const doc = policyDocOf(s);
check('policy file: version 2 with the chains, assets and ceiling rules', doc.version === 2 && eq(doc.rules.map((r) => r.name), ['allowed-chains', 'allowed-assets', 'daily-ceiling']));
check('policy file: chains as not_in, deny', eq(doc.rules[0].when, { chain: { not_in: s.chains } }) && doc.rules[0].effect === 'deny');
const assets = doc.rules[1].when.asset.not_in;
check('policy file: assets by address (the pinned USDC of each allowed chain that has one) and native', assets.includes('native') && s.chains.filter((c) => PINNED_ASSET[c]).every((c) => assets.includes(PINNED_ASSET[c])) && assets.every((a) => a === 'native' || /^0x[0-9a-f]{40}$/.test(a)) && eq(doc.rules[1].when.action, ['transfer', 'x402', 'swap', 'permit']));
check('policy file: USDC on any chain lists every pinned address', eq(policyDocOf(setPart(d, 'assets', ['usdc'])).rules[0].when.asset.not_in, [...new Set(CHAINS.map((c) => PINNED_ASSET[c.id]).filter(Boolean))]));
check('policy file: the ceiling is an allow rule with a budget that refuses past it', eq(doc.rules[2], { name: 'daily-ceiling', description: doc.rules[2].description, effect: 'allow', budget: { daily_usd: 500, over: 'deny' } }));
check('policy file: the text is the document as JSON, one trailing newline', policyTextOf(s) === `${JSON.stringify(doc, null, 2)}\n`);
const cfg = mcpConfigOf(s, '1.9.0');
check('MCP config: npx -y leeway-mcp@<version>, the env', eq(cfg.mcpServers.leeway, { command: 'npx', args: ['-y', 'leeway-mcp@1.9.0'], env }) && mcpConfigText(s, '1.9.0') === `${JSON.stringify(cfg, null, 2)}\n`);
check('env file: parses back to the same settings', eq(parseEnvFile(envFileText(s, '1.9.0')), env) && envFileText(s, '9.8.7').startsWith(['#', 'leeway-mcp', '9.8.7', 'settings'].join(' ')));
check('parseEnvFile: comments, blanks and lines without = are skipped; = in a value is kept; CRLF is read', eq(parseEnvFile('# c\n\nA=1\r\nB==2\nnoeq\n'), { A: '1', B: '=2' }));
const cmds = commandsOf(s, '1.9.0');
check('commands: setup first, policy check, the session, team, stop', eq(cmds.map((c) => c.id), ['setup', 'policy-check', 'session-0', 'team', 'stop']));
check('commands: a path with a space is quoted', cmds[1].cmd === 'npx -y leeway-mcp@1.9.0 policy check --policy "/srv/my agent/leeway.policy.json"');
check('commands: a path with shell characters is escaped inside the quotes', commandsOf(setPart(s, 'policyPath', '/x/$(rm)`a`"b".json'), '1.9.0')[1].cmd.endsWith('--policy "/x/\\$(rm)\\`a\\`\\"b\\".json"'));
check('commands: the session as leeway-mcp session start takes it', cmds[2].cmd === 'npx -y leeway-mcp@1.9.0 session start --budget 30 --per-payment 15 --merchant shop.example --hours 4 --max-payments 5');
check('commands: only agent-template presets have the 1.10 template command', PRESETS.every((p) => commandsOf(presetSetup(p.id), '1.9.0').some((c) => c.id === 'template' && c.next) === (p.source.kind === 'agent-template')));
check('commands: an edited preset no longer offers its template command', !commandsOf(setField(presetSetup('shopping'), 'LEEWAY_PER_TX_LIMIT_USD', '1'), '1.9.0').some((c) => c.id === 'template'));
check('commands: shopping passes the first allowlisted merchant, devops the provider budgets', commandsOf(presetSetup('shopping'), '1.9.0').find((c) => c.id === 'template').cmd === 'npx -y leeway-mcp init --template shopping-agent --merchants shop.example' && commandsOf(presetSetup('devops'), '1.9.0').find((c) => c.id === 'template').cmd.endsWith('--providers compute.example=10,builds.example=5'));

// share token
const setups = [d, ...PRESETS.map((p) => presetSetup(p.id)), s, evil, setField(presetSetup('trading'), 'LEEWAY_DAILY_LIMIT_USD', '77'), setField(presetSetup('shopping'), 'LEEWAY_ALLOWLIST', ''), setPart(presetSetup('team'), 'chains', null)];
for (const [i, x] of setups.entries()) {
  const t = shareToken(x), back = readShareToken(t);
  const want = { ...normalizeSetup(x), policyPath: DEFAULT_POLICY_PATH };
  check(`share token ${i + 1} (${x.preset || 'edited'}): ${t.length} characters, reads back to the same setup`, eq(back, want) && /^p1\.[A-Za-z0-9_-]*$/.test(t), JSON.stringify({ back, want }));
}
check('share token: an edited preset travels as its changes (short)', shareToken(setField(presetSetup('trading'), 'LEEWAY_DAILY_LIMIT_USD', '77')).length < 80);
check('share link: the builder route on leeway.icu', shareLink(d).startsWith(SHARE_BASE) && SHARE_BASE === 'https://leeway.icu/app/#/policy/');
check('share token: the policy path stays on the device', !Buffer.from(shareToken(s).slice(3), 'base64url').toString().includes('/srv/'));
const bad = ['', 'p2.e30', 'p1.', 'p1.!!', 'p1.' + 'A'.repeat(7000), b64('not json'), b64([1, 2]), b64('null'), b64({ p: 'nope' }), b64({ b: '__proto__' }), Buffer.from([0xff, 0xfe]).toString('base64url')];
check('share token: malformed, too long, unknown presets and non-objects read as nothing', bad.every((t) => readShareToken(t) === null), JSON.stringify(bad.map((t) => readShareToken(t))));
const hostile = readShareToken(b64({ e: { OWNER_PUBKEY: 'x', PER_TX_LIMIT_USD: '3', __proto__: { polluted: 1 }, 'POLICY_FILE': '/etc/passwd' }, s: [{ merchant: 'x.example', budgetUsd: 1e12, perPaymentUsd: 1, hours: 1 }], c: 'base', t: 1 }));
check('share token: only builder settings; no owner key, no policy file path, no prototype keys; caps bounded', hostile && eq(hostile.env, { LEEWAY_PER_TX_LIMIT_USD: '3' }) && hostile.sessions.length === 0 && hostile.chains === null && hostile.team === false && ({}).polluted === undefined, JSON.stringify(hostile));

// cards and timing
check(`the deck: ${DECK.length} cards, unique ids`, DECK.length === 13 && new Set(DECK.map((c) => c.id)).size === DECK.length && DECK.every((c) => CARD[c.id] === c));
const r1 = cardActions(d, 'micro10', 0);
check('micro10: ten $0.10 x402 payments one minute apart, then a step', r1.actions.length === 10 && r1.actions.every((a, i) => a.kind === 'x402' && a.usd === 0.1 && a.at === i * MIN_MS && a.card === 'micro10') && r1.next === 9 * MIN_MS + STEP_MS);
const all = actionsOf(d, DECK.map((c) => c.id));
check(`all cards: ${all.length} actions in time order, under the cap of ${MAX_ACTIONS}`, all.length > 40 && all.length <= MAX_ACTIONS && all.every((a, i) => i === 0 || a.at >= all[i - 1].at));
check('the wait card moves the clock an hour, adds no action', cardActions(d, 'wait', 0).actions.length === 0 && cardActions(d, 'wait', 0).next >= HOUR_MS);
check('the stop card: the owner presses stop, then a $1 payment', eq(cardActions(d, 'stop', 0).actions.map((a) => a.kind), ['stop', 'x402']));
check('other chain: never the home chain', cardActions(d, 'other-chain', 0).actions[0].chain !== homeChain(d) && cardActions(setField(d, 'LEEWAY_EXECUTION_CHAINS', 'arbitrum'), 'other-chain', 0).actions[0].chain !== 'arbitrum');
check('the look-alike shares 4 first and last characters with the supplier and is not it', WORLD.lookalike !== WORLD.supplier && WORLD.lookalike.slice(0, 6) === WORLD.supplier.slice(0, 6) && WORLD.lookalike.slice(-4) === WORLD.supplier.slice(-4));
check('session cards use the first session; hints say what to set first', cardActions(presetSetup('shopping'), 'session-over', 0).actions[0].usd === 20 && cardHint(d, 'session-in') && cardHint(d, 'listed') && cardHint(d, 'denied-sub') && cardHint(presetSetup('shopping'), 'session-in') === null);
check('an unknown card: no action', cardActions(d, 'nope', 5).actions.length === 0 && cardActions(d, 'nope', 5).next === 5);
check('custom: x402 needs a host, transfer a 0x address of 40 hex, a known chain, from 0 USD up to a million', customAction({ kind: 'x402', usd: '2', chain: 'base', host: 'API.Example' })?.host === 'api.example' && customAction({ kind: 'x402', usd: 2, chain: 'base', host: 'no host' }) === null && customAction({ kind: 'transfer', usd: 2, chain: 'base', to: '0x123' }) === null && customAction({ kind: 'transfer', usd: 2, chain: 'mars', to: `0x${'a'.repeat(40)}` }) === null && customAction({ kind: 'swap', usd: -1, chain: 'base' }) === null && customAction({ kind: 'swap', usd: 1e7, chain: 'base' }) === null && customAction({ kind: 'mint', usd: 1, chain: 'base' }) === null);
check('custom: a card of its own', cardActions(d, { custom: { kind: 'swap', usd: 3, chain: 'base' } }, 0).actions[0].card === 'custom');
check('earlier days: approved payments to the weather API and the supplier, two days', eq(historyOf(d).map((h) => [h.daysAgo, h.action.kind]), [[2, 'x402'], [2, 'transfer'], [1, 'x402'], [1, 'transfer']]));

// what the screen shows
check('describeAction', describeAction({ kind: 'x402', usd: 0.1, host: 'a.example' }) === 'x402 $0.10 · a.example' && describeAction({ kind: 'transfer', usd: 50, to: WORLD.supplier, chain: 'base', asset: 'usdc' }) === '$50 USDC → 0x1111…2222 · base' && describeAction({ kind: 'stop' }) === 'Owner presses Stop');
check('fmt and clock', fmt(3) === '3' && fmt(0.1) === '0.10' && fmt('x') === '0' && clock(0) === '09:00' && clock(HOUR_MS + 5 * MIN_MS) === '10:05' && clock(15 * HOUR_MS) === '00:00');
const res = [{ at: 0, action: { kind: 'x402', usd: 2 }, verdict: 'paid', spent: 2, micro: 0, microDaily: 50 }, { at: MIN_MS, action: { kind: 'x402', usd: 0.5 }, verdict: 'paid', spent: 2.5, micro: 0.5, microDaily: 50 }, { at: 2 * MIN_MS, action: { kind: 'stop' }, verdict: 'stopped' }, { at: 3 * MIN_MS, action: { kind: 'x402', usd: 1 }, verdict: 'refused', spent: 2.5, micro: 0.5, microDaily: 50 }];
check('tally', eq(tally(res), { paid: 2, held: 0, refused: 1, paidUsd: 2.5 }));
const tl = timelineOf(d, res);
check('timeline: a point per payment, the stop marked, the daily limit, at least an hour wide', tl.pts.length === 3 && eq(tl.stops, [2 * MIN_MS]) && tl.daily === 50 && tl.end >= HOUR_MS && tl.top === 50);
check('timeline: the ceiling raises the top', timelineOf(presetSetup('team'), []).top === 500);
check('toolFor: payments has x402_pay, not send_transaction', toolFor(presetSetup('shopping'), { kind: 'x402' }).has && !toolFor(presetSetup('shopping'), { kind: 'transfer' }).has);
check('every field has a label and a group', FIELDS.every((f) => f.label && f.group && FIELD[f.key] === f));
console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
