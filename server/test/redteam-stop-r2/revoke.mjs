// Red team R2: the revoke exemption bounds while stopped (R1 P3-1 fix): $1 with fee, allowance not 0, 10 per stop,
// once per token+spender per process. Concurrency, several processes, other approval shapes, batches, typed data.
// Run from server/: node test/redteam-stop-r2/revoke.mjs (or all of them: node test/redteam-stop-r2.js)
import { envFor, js, jsBg, cli, ledgerOf, held, note, finish, SRC } from './lib.mjs';

const PRE = `
  const P = await import(${SRC('policy.js')});
  const X = await import(${SRC('execute.js')});
  const { knownTokenList } = await import(${SRC('contracts.js')});
  const token = knownTokenList('base-sepolia')[0];
  const sp = (n) => '0x' + String(n).repeat(40).slice(0, 40);
  const hex = (n) => BigInt(n).toString(16).padStart(64, '0');
  const approve0 = (s) => '0x095ea7b3' + s.slice(2).padStart(64, '0') + '0'.repeat(64);
  const action = { type: 'revoke', chain: 'base-sepolia', contract: token, method: '0x095ea7b3', assets: [token] };
  const revokeGate = async (spender, extra = {}) => {
    const params = { kind: 'tx', chain: 'base-sepolia', to: token, data: approve0(spender), value: '0', ...extra };
    const pol = P.evaluate({ valueUsd: 0, recipient: token, action });
    const g = await X.gate({ kind: 'tx', params, summary: 'revoke', valueUsd: 0, policy: pol, verdict: 'OK', meta: { tool: 'tx', chain: 'base-sepolia' } });
    return { g, pol };
  };
  // after a revoke is broadcast execute.js records it (a $0 spend with action type revoke)
  const recordIt = (g, pol) => { if (g.claim) P.record({ valueUsd: 0, counterparty: token, memo: 'tx 0x01 on base-sepolia', policy: pol, claim: g.claim }); };
`;
const ENV = { LEEWAY_UNKEYED_OWNER: 'agent-can-approve', LEEWAY_REQUIRE_APPROVAL: 'false', STUB_ALLOWANCE: '1000000' };

try {
  /* ---------- concurrency inside one process (each case in its own state folder; hourly tx limit raised so only the stop bounds count) ---------- */
  {
    const E = { ...ENV, LEEWAY_MAX_TX_PER_HOUR: '100' };
    const seq = js(envFor('c-seq', E), PRE + `
      P.stopSpending({ by: 'cli', reason: 'incident' });
      let n = 0; for (let i = 0; i < 15; i++) { const x = await revokeGate('0x' + (0xc0 + i).toString(16).repeat(20)); if (x.g.ok) { n++; recordIt(x.g, x.pol); } }
      out.n = n; out.max = P.STOP_REVOKES_PER_STOP;
      let k = 0; for (let i = 0; i < 3; i++) { const x = await revokeGate(sp(5)); if (x.g.ok) { k++; recordIt(x.g, x.pol); } }
      out.sameSeq = k;
    `, { chain: true });
    const same = js(envFor('c-same', E), PRE + `
      P.stopSpending({ by: 'cli', reason: 'incident' });
      const r = await Promise.all(Array.from({ length: 15 }, () => revokeGate(sp(5))));
      out.n = r.filter((x) => x.g.ok).length; for (const x of r) recordIt(x.g, x.pol);
    `, { chain: true });
    const many = js(envFor('c-many', E), PRE + `
      P.stopSpending({ by: 'cli', reason: 'incident' });
      const r = await Promise.all(Array.from({ length: 15 }, (_, i) => revokeGate('0x' + (0xa0 + i).toString(16).repeat(20))));
      out.n = r.filter((x) => x.g.ok).length; for (const x of r) recordIt(x.g, x.pol);
      out.recorded = (await import('node:fs')).readFileSync(P.ledgerPaths().log, 'utf8').split('\\n').filter((l) => /"kind":"stop_revoke"/.test(l)).length; // revoke slots taken under the ledger lock
    `, { chain: true });
    const dflt = js(envFor('c-default', ENV), PRE + `
      P.stopSpending({ by: 'cli', reason: 'incident' });
      const r = await Promise.all(Array.from({ length: 30 }, () => revokeGate(sp(5))));
      out.n = r.filter((x) => x.g.ok).length; for (const x of r) recordIt(x.g, x.pol);
    `, { chain: true });
    held('P3-1', 'sequential (control): at most 10 revokes pass one stop; the same token+spender once', seq.n === seq.max && seq.sameSeq === 0, JSON.stringify(seq));
    held('P3-1', '15 parallel revokes of ONE token+spender: at most one passes without the owner', same.n <= 1, `${same.n} of 15 passed the stop without the owner ${same.error ?? ''}`);
    held('P3-1', '15 parallel revokes of distinct spenders: at most 10 pass one stop (10 slots taken under the ledger lock)', many.n <= 10 && many.recorded === 10, `${many.n} of 15 passed (cap 10); ${many.recorded} slots taken ${many.error ?? ''}`);
    note('P3-1', `with the default LEEWAY_MAX_TX_PER_HOUR (20), 30 parallel revokes of one allowance: ${dflt.n} passed; the hourly transaction limit (and $1 each) is the bound that remains`);
  }

  /* ---------- several processes ---------- */
  {
    const env = envFor('multi', { ...ENV, LEEWAY_MAX_TX_PER_HOUR: '100' });
    cli(env, 'stop', '--reason', 'incident');
    // the same token+spender from 3 processes, one after the other (each records its revoke)
    const seqRuns = [];
    for (let i = 0; i < 3; i++) seqRuns.push(js(env, PRE + `const x = await revokeGate(sp(7)); out.ok = x.g.ok; recordIt(x.g, x.pol);`, { chain: true }));
    note('P3-1', `same token+spender from 3 processes in turn: ${seqRuns.filter((r) => r.ok).length} passed (documented: "once per process"; on a real chain the allowance read would be 0 after the first one confirms)`);
    // 12 processes in parallel, distinct spenders: does the per-stop cap hold across processes?
    const bg = Array.from({ length: 12 }, (_, i) => jsBg(env, PRE + `const x = await revokeGate('0x' + (${0xd0 + i}).toString(16).repeat(20)); out.ok = x.g.ok; await new Promise((r) => setTimeout(r, 300)); recordIt(x.g, x.pol);`, { chain: true }));
    const rs = await Promise.all(bg.map((b) => b.done));
    const passed = rs.filter((r) => r.ok).length;
    const recorded = ledgerOf(env).filter((e) => e.action?.type === 'revoke' && !e.kind).length;
    held('P3-1', '12 processes in parallel (distinct spenders, before any revoke is recorded): at most 10 pass the stop', passed + seqRuns.filter((r) => r.ok).length <= 10, `${passed} of 12 parallel passed, plus ${seqRuns.filter((r) => r.ok).length} earlier; ${recorded} revokes recorded under one stop; errors: ${rs.filter((r) => r.error).length}`);
  }

  /* ---------- fee bound, unreadable allowance, Firewall `from` ---------- */
  {
    const env = envFor('fee', ENV);
    const o = js(env, PRE + `
      P.stopSpending({ by: 'cli', reason: 'incident' });
      const fw = (spender, usd, from = '0x1111111111111111111111111111111111111111') => {
        const params = { kind: 'proxy_tx', chain: 'base-sepolia', method: 'eth_sendTransaction', from, to: token, data: approve0(spender), value: '0', tx: { to: token, data: approve0(spender) } };
        const pol = P.evaluate({ valueUsd: usd, recipient: token, action });
        return X.gate({ kind: 'proxy_tx', params, summary: 'revoke', valueUsd: usd, policy: pol, verdict: 'OK', meta: { tool: 'tx', chain: 'base-sepolia' } }).then((g) => ({ ok: g.ok, status: g.out?.status, why: (g.out?.reasons ?? [g.out?.reason]).join(' | ').slice(0, 140) }));
      };
      out.cheap = await fw(sp(1), 0.99);
      out.over = await fw(sp(2), 1.01);
      out.nan = await fw(sp(3), NaN);
      out.neg = await fw(sp(4), -50);
      out.badFrom = await fw(sp(6), 0, 'not-an-address');
      out.anyFrom = await fw(sp(8), 0, '0x9999999999999999999999999999999999999999');
    `, { chain: true });
    held('P3-1', 'Firewall revoke at $0.99 passes, at $1.01 goes to the owner', o.cheap?.ok === true && o.over?.status === 'pending_approval', `${JSON.stringify(o.cheap)} | ${JSON.stringify(o.over)}`);
    held('P3-1', 'a NaN or negative price does not slip past the $1 bound as "0"', !(o.nan?.ok) && !(o.neg?.ok), `nan ${JSON.stringify(o.nan)} | neg ${JSON.stringify(o.neg)}`);
    held('P3-1', 'unreadable allowance (owner address unusable) goes to the owner', o.badFrom?.ok === false && o.badFrom.status === 'pending_approval', JSON.stringify(o.badFrom));
    note('P3-1', `Firewall: the allowance is read for the client-supplied tx.from (${JSON.stringify(o.anyFrom)}); a client can name any address with a live allowance. The upstream wallet still signs as its own account (it refuses a foreign from), so this only defeats the "allowance not 0" check, not the $1 and 10-per-stop bounds`);
  }

  /* ---------- other approval shapes and batches while stopped ---------- */
  {
    const env = envFor('shapes', ENV);
    const o = js(env, PRE + `
      P.stopSpending({ by: 'cli', reason: 'incident' });
      const PERMIT2 = '0x000000000022d473030f116ddee9f6b43ac78ba3';
      const shapes = {
        permit2Approve0: { to: PERMIT2, data: '0x87517c45' + token.slice(2).padStart(64, '0') + sp(9).slice(2).padStart(64, '0') + '0'.repeat(64) + '0'.repeat(64) },
        permit2Lockdown: { to: PERMIT2, data: '0xcc53287f' + hex(32) + hex(1) + token.slice(2).padStart(64, '0') + sp(9).slice(2).padStart(64, '0') },
        increaseAllowance0: { to: token, data: '0x39509351' + sp(9).slice(2).padStart(64, '0') + '0'.repeat(64) },
        decreaseAllowance: { to: token, data: '0xa457c2d7' + sp(9).slice(2).padStart(64, '0') + hex(1000) },
        setApprovalForAllFalse: { to: token, data: '0xa22cb465' + sp(9).slice(2).padStart(64, '0') + '0'.repeat(64) },
        approve0WithValue: { to: token, data: approve0(sp(9)), value: '1' },
        approve0TrailingBytes: { to: token, data: approve0(sp(9)) + 'deadbeef' },
        approve0UnknownToken: { to: '0x' + 'ab'.repeat(20), data: approve0(sp(9)) },
        approve1: { to: token, data: '0x095ea7b3' + sp(9).slice(2).padStart(64, '0') + hex(1) },
        approve0UpperCase: { to: token.toUpperCase().replace('0X', '0x'), data: approve0(sp(9)).toUpperCase().replace('0X', '0x') },
      };
      out.r = {};
      for (const [k, c] of Object.entries(shapes)) {
        const params = { kind: 'tx', chain: 'base-sepolia', to: c.to, data: c.data, value: c.value ?? '0' };
        const pol = P.evaluate({ valueUsd: 0, recipient: c.to, action: { type: 'revoke', chain: 'base-sepolia', contract: c.to, method: c.data.slice(0, 10) } });
        const g = await X.gate({ kind: 'tx', params, summary: k, valueUsd: 0, policy: pol, verdict: 'OK', meta: { tool: 'tx', chain: 'base-sepolia' } });
        out.r[k] = g.ok ? 'PASSED' : (g.out?.status ?? 'no');
      }
      // batches of revokes: Firewall wallet_sendCalls / a batch kind; typed data (Permit, Permit2 PermitSingle with amount 0)
      for (const kind of ['proxy_calls', 'calls', 'proxy_sign', 'proxy_raw', 'x402', 'mcp_upstream']) {
        const g = await X.gate({ kind, params: { kind, chain: 'base-sepolia', calls: [{ to: token, data: approve0(sp(9)), value: '0' }, { to: token, data: approve0(sp(8)), value: '0' }] }, summary: kind, valueUsd: 0, policy: P.evaluate({ valueUsd: 0, recipient: token, action }), verdict: 'OK', meta: {} });
        out.r[kind] = g.ok ? 'PASSED' : (g.out?.status ?? 'no');
      }
    `, { chain: true });
    const r = o.r ?? {};
    // Permit2 approve(token, spender, 0, 0) is a pure allowance-to-zero: since the integration report it passes
    // under the same bounds as an ERC-20 revoke (see integ.mjs). Everything else must stay blocked.
    const passed = Object.entries(r).filter(([k, v]) => v === 'PASSED' && k !== 'approve0UpperCase' && k !== 'permit2Approve0').map(([k]) => k);
    held('P3-1', 'Permit2 approve(token, spender, 0, 0) passes under the revoke bounds', r.permit2Approve0 === 'PASSED', `${r.permit2Approve0}`);
    held('P3-1', 'while stopped no other approval shape (Permit2 lockdown, increase/decreaseAllowance, setApprovalForAll, value, trailing bytes, unknown token, approve(x,1)) or batch/typed-data kind passes the gate', passed.length === 0, `${JSON.stringify(r)} ${o.error ?? ''}`);
    note('P3-1', `approve(spender,0) in upper-case hex on a known token: ${r.approve0UpperCase} (it is a revoke either way)`);
  }

  /* ---------- the signer-level exemption vs a batch of revokes ---------- */
  {
    const env = envFor('sigbatch', ENV);
    const o = js(env, PRE + `
      const S = await import(${SRC('signers/index.js')});
      const signed = [];
      const s = S.screened({ capabilities: {}, sendTransaction: async () => 'x', sendCalls: async (c, xs) => { signed.push(xs.length); return 'batch'; } });
      P.stopSpending({ by: 'cli', reason: 'incident' });
      const many = Array.from({ length: 50 }, (_, i) => ({ to: token, data: approve0('0x' + (i + 16).toString(16).padStart(40, '0')), value: '0' }));
      try { out.r = await s.sendCalls('base-sepolia', many); } catch (e) { out.r = 'refused'; }
      out.signed = signed;
    `, { chain: true });
    note('P3-1', `the signer guard lets a batch of 50 approve(x,0) through (${JSON.stringify(o.signed)}); every gate path refuses such a batch while stopped (above), so this matters only for a future caller that skips the gate`);
  }
} finally {
  finish('rt2-revoke');
}
