// Allowance Guard screen model (site/app/screens/allowances/model.js), offline, over the engine's real answers for the
// recorded chains (test/fixtures/*.json, checked against the engine by community/crew/test/miniapp-allowances.test.mjs):
// the wallet headline and its counts, value at risk summed over chains, the riskiest-first order, filters, the
// "revoke all dangerous" batch (Permit2 together), coverage lines (full, partial, failed, waiting), formatting, and
// address parsing.
// Run: node site/app/screens/allowances/test/model.test.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as M from '../model.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const eth = JSON.parse(fs.readFileSync(path.join(here, 'fixtures/ethereum.json'), 'utf8'));
const base = JSON.parse(fs.readFileSync(path.join(here, 'fixtures/base.json'), 'utf8'));
let failed = 0, passed = 0;
const check = (name, ok, extra = '') => { console.log(`${ok ? '✓' : '✕'} ${name}${!ok && extra ? `  · ${extra}` : ''}`); if (ok) passed++; else failed++; };
const clean = { ...base, chain: 'arbitrum', chainId: 42161, name: 'Arbitrum One', rows: [], summary: { ...base.summary, open: 0, usdAtRisk: null }, coverage: { ...base.coverage, state: 'full', reasons: [] } };
const chains = (states) => states.map(([key, name, state, report, error]) => ({ key, name, state, report, error }));

{
  const m = M.buildModel(chains([['ethereum', 'Ethereum', 'done', eth], ['base', 'Base', 'done', base], ['arbitrum', 'Arbitrum One', 'done', clean], ['mode', 'Mode', 'error', null, { message: 'Mode took too long to answer.' }]]));
  const s = m.summary;
  check('headline: dangerous approvals first ("2 dangerous approvals", red)', s.headline === 'danger' && s.tone === 'no' && s.title === '2 dangerous approvals');
  check('counts over every chain: 7 open, 2 revoke now, 4 revoke, 1 review', s.open === 7 && s.revokeNow === 2 && s.revoke === 4 && s.review === 1, JSON.stringify(s));
  check('value at risk: the chains\' own totals added (7,700 + 50)', s.usdAtRisk === 7750);
  check('chains: 4 of 4 answered, Base partial, Mode failed', s.chainsDone === 4 && s.chainsTotal === 4 && s.partial.join() === 'Base' && s.failed.join() === 'Mode' && !s.loading);
  check('order: revoke now before revoke before review, the larger value at risk first', m.rows[0].verdict === 'revoke_now' && m.rows[0].atRisk.usd === 6000 && m.rows.at(-1).verdict === 'review' && m.rows.findIndex((r) => r.verdict === 'revoke') > m.rows.findIndex((r) => r.verdict === 'revoke_now'));
  check('every row carries its chain and a revoke checked in the browser', m.rows.every((r) => r.chainName && r.chainId && r.verify.ok));
  check('filters: danger = 6, review = 1, all = 7', M.filterRows(m.rows, 'danger').length === 6 && M.filterRows(m.rows, 'review').length === 1 && M.filterRows(m.rows, 'all').length === 7);
  const batch = M.dangerBatch(m.danger);
  const ethB = batch.find((g) => g.chainId === 1);
  check('revoke all dangerous: grouped by chain (Ethereum 5, Base 1)', batch.length === 2 && ethB.rows.length === 5 && batch.find((g) => g.chainId === 8453).rows.length === 1);
  check('revoke all dangerous: every call decodes as a revoke; the Permit2 row is a Permit2 approve', ethB.txs.every((t) => t.decoded) && ethB.txs.filter((t) => t.decoded.kind === 'permit2').length === 1 && ethB.txs.length === 5);
  const lines = M.rowLines(m.rows[0]);
  check('row lines: WETH via Permit2, look-alike spender named, $6,000 at risk, verdict "Revoke now"', lines.title === 'WETH via Permit2' && /^Look-alike of KyberSwap router/.test(lines.sub) && lines.risk === '$6,000 at risk' && lines.verdict.label === 'Revoke now' && lines.amount === 'Unlimited');
  const nft = m.rows.find((r) => r.kind === 'nft');
  check('row lines: an NFT approval says "All items" and its collection', M.rowLines(nft).amount === 'All items' && M.rowLines(nft).title === 'BoredApeYachtClub' && M.rowLines(nft).kind === 'NFT');
  const cov = M.coverageLine({ state: 'done', report: base });
  check('coverage: partial with the node\'s reasons', cov.label === 'Partial' && cov.tone === 'hold' && cov.reasons.length === 1 && /named contracts/.test(cov.reasons[0]));
  check('coverage: full, failed, waiting, reading', M.coverageLine({ state: 'done', report: eth }).label === 'Full' && M.coverageLine({ state: 'error', error: { message: 'x' } }).label === 'Failed' && M.coverageLine({ state: 'queued' }).label === 'Waiting' && M.coverageLine({ state: 'loading' }).label === 'Reading');
}
{
  const m = M.buildModel(chains([['arbitrum', 'Arbitrum One', 'done', clean], ['base', 'Base', 'loading']]));
  check('while chains are still reading: "reading", no clean verdict yet', m.summary.headline === 'reading' && m.summary.loading);
  const c = M.buildModel(chains([['arbitrum', 'Arbitrum One', 'done', clean]]));
  check('all chains read in full, nothing open: "No open approvals found", green', c.summary.headline === 'clean' && c.summary.tone === 'ok' && /Every chain was read/.test(c.summary.lede) && c.summary.usdAtRisk === null);
  const p = M.buildModel(chains([['base', 'Base', 'done', { ...base, rows: [], summary: { ...base.summary, open: 0, usdAtRisk: null } }]]));
  check('nothing open but read in part: says so', p.summary.headline === 'clean' && /in part/.test(p.summary.lede));
  const f = M.buildModel(chains([['mode', 'Mode', 'error', null, { message: 'x' }]]));
  check('every chain failed: "Not every chain answered", never "clean"', f.summary.headline === 'unclear');
  const tampered = JSON.parse(JSON.stringify(eth));
  tampered.rows[0].revoke.data = tampered.rows[0].revoke.data.replace(/0{64}$/, 'f'.repeat(64));
  const t = M.buildModel(chains([['ethereum', 'Ethereum', 'done', tampered]]));
  check('a revoke from the server that is not the one built here is not offered (and leaves "revoke all")', !t.rows[0].verify.ok && !t.danger.includes(t.rows[0]) && t.danger.length === 4);
}
{
  check('parseAddress: trims, lower-cases, takes an ethereum: link, refuses junk', M.parseAddress('  0x5EED00000000000000000000000000000000A11C ') === '0x5eed00000000000000000000000000000000a11c' && M.parseAddress('ethereum:0x5eed00000000000000000000000000000000a11c@1') === '0x5eed00000000000000000000000000000000a11c' && M.parseAddress('0x123') === null && M.parseAddress('vitalik.eth') === null && M.parseAddress(undefined) === null);
  check('fmtUsd', M.fmtUsd(7750) === '$7,750' && M.fmtUsd(12.5) === '$12.50' && M.fmtUsd(2_500_000) === '$2.50M' && M.fmtUsd(NaN) === '—');
  check('fmtAge', M.fmtAge(0) === 'today' && M.fmtAge(1) === 'yesterday' && M.fmtAge(28) === '28 days ago' && M.fmtAge(120) === '4 months ago' && M.fmtAge(800) === '2.2 years ago' && M.fmtAge(null) === 'age unknown');
  check('fmtAmount', M.fmtAmount({ unlimited: true, human: 'unlimited' }) === 'Unlimited' && M.fmtAmount({ unlimited: false, human: '500' }) === '500' && M.fmtAmount({ unlimited: false, human: '1234567.891' }) === '1,234,567' && M.fmtAmount({ unlimited: false, human: '12.345678' }) === '12.3456');
}
console.log(`\nAllowance Guard model: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
