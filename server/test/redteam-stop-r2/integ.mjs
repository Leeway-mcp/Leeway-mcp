// Stop switch × the integration run (D:\leeway-review\integ-1222\REPORT.md): revokes the allowance watchdog proposes while
// spending is stopped, and the container health check. Run from server/: node test/redteam-stop-r2/integ.mjs
//   PERMIT2  approve(token, spender, 0, expiration) on the canonical Permit2 passes a stop under the bounded revoke rules
//            (allowance on Permit2 not 0, a slot under the ledger lock); a Permit2 approve with an amount, or the same
//            calldata on another address, is refused
//   UNKNOWN  approve(spender, 0) on a contract Leeway does not know goes to the owner (never refused); with the owner's
//            approval it passes the gate and the signer's stop check; approve(x, 1) there is refused
//   HEALTH   doctor --health passes while stopped (also with an unverified resume); plain doctor flags it
import { envFor, js, cli, held, finish, SRC, TG } from './lib.mjs';

const PERMIT2 = '0x000000000022D473030F116dDEE9F6B43aC78BA3';
const w = (hex) => hex.toLowerCase().replace(/^0x/, '').padStart(64, '0');

try {
  /* ---------- PERMIT2 + UNKNOWN through execute.gate and the screened signer ---------- */
  {
    const env = envFor('integ-revoke', { LEEWAY_UNKEYED_OWNER: 'agent-can-approve', LEEWAY_REQUIRE_APPROVAL: 'false' });
    const o = js(env, `
      const P = await import(${SRC('policy.js')});
      const X = await import(${SRC('execute.js')});
      const S = await import(${SRC('signers/index.js')});
      const { createApproval, decide } = await import(${SRC('approvals.js')});
      const { knownTokenList } = await import(${SRC('contracts.js')});
      const { txAction } = await import(${SRC('onchain.js')});
      const token = knownTokenList('base-sepolia')[0];
      const UNKNOWN = '0x7777777777777777777777777777777777777777';
      const sp = (n) => '0x' + String(n).repeat(40).slice(0, 40);
      const p2 = (tok, spender, amount = 0n, exp = 0n) => '0x87517c45' + ${JSON.stringify('')} + [tok, spender].map((a) => a.toLowerCase().slice(2).padStart(64, '0')).join('') + amount.toString(16).padStart(64, '0') + exp.toString(16).padStart(64, '0');
      const erc = (spender, amount = 0n) => '0x095ea7b3' + spender.toLowerCase().slice(2).padStart(64, '0') + amount.toString(16).padStart(64, '0');
      const gate = async (to, data, extra = {}) => {
        const params = { kind: 'tx', chain: 'base-sepolia', to, data, value: '0' };
        const action = txAction({ chain: 'base-sepolia', to, data, changes: [] });
        const policy = P.evaluate({ valueUsd: 0, recipient: to, action });
        const g = await X.gate({ kind: 'tx', params, summary: 'revoke', valueUsd: 0, policy, verdict: 'OK', meta: { tool: 'tx', chain: 'base-sepolia' }, ...extra });
        if (g.claim) P.record({ valueUsd: 0, counterparty: to, memo: 'revoke', policy, claim: g.claim });
        return { ok: g.ok, status: g.out?.status ?? null, why: g.out?.reasons?.[0] ?? g.out?.reason ?? '', action: action.type, decision: policy.decision };
      };
      out.kinds = {
        permit2: X.revokeKind({ kind: 'tx', chain: 'base-sepolia', to: PERMIT2_ADDR, data: p2(token, sp(3)), value: '0' }),
        permit2Exp: X.revokeKind({ kind: 'tx', chain: 'base-sepolia', to: PERMIT2_ADDR, data: p2(token, sp(3), 0n, 1767225600n), value: '0' }),
        permit2Amount: X.revokeKind({ kind: 'tx', chain: 'base-sepolia', to: PERMIT2_ADDR, data: p2(token, sp(3), 1n), value: '0' }),
        permit2Elsewhere: X.revokeKind({ kind: 'tx', chain: 'base-sepolia', to: UNKNOWN, data: p2(token, sp(3)), value: '0' }),
        permit2Value: X.revokeKind({ kind: 'tx', chain: 'base-sepolia', to: PERMIT2_ADDR, data: p2(token, sp(3)), value: '1' }),
        permit2ZeroSpender: X.revokeKind({ kind: 'tx', chain: 'base-sepolia', to: PERMIT2_ADDR, data: p2(token, '0x' + '0'.repeat(40)), value: '0' }),
        permit2Trailing: X.revokeKind({ kind: 'tx', chain: 'base-sepolia', to: PERMIT2_ADDR, data: p2(token, sp(3)) + '00', value: '0' }),
        known: X.revokeKind({ kind: 'tx', chain: 'base-sepolia', to: token, data: erc(sp(3)), value: '0' }),
        unknown: X.revokeKind({ kind: 'tx', chain: 'base-sepolia', to: UNKNOWN, data: erc(sp(3)), value: '0' }),
        unknownOne: X.revokeKind({ kind: 'tx', chain: 'base-sepolia', to: UNKNOWN, data: erc(sp(3), 1n), value: '0' }),
      };
      P.stopSpending({ by: 'cli', reason: 'incident' });
      // Permit2 revoke with a live Permit2 allowance: passes; the same again goes to the owner; a zero one goes to the owner
      process.env.STUB_PERMIT2_AMOUNT = '5000000';
      out.p2a = await gate(PERMIT2_ADDR, p2(token, sp(4)));
      out.p2again = await gate(PERMIT2_ADDR, p2(token, sp(4)));
      process.env.STUB_PERMIT2_AMOUNT = '0';
      out.p2zero = await gate(PERMIT2_ADDR, p2(token, sp(5)));
      process.env.STUB_PERMIT2_AMOUNT = '5000000';
      out.p2amount = await gate(PERMIT2_ADDR, p2(token, sp(6), 1n));
      out.p2elsewhere = await gate(UNKNOWN, p2(token, sp(6)));
      // the signer's own stop check: a Permit2 revoke signs, a Permit2 approve with an amount does not
      const fake = { capabilities: {}, sendTransaction: async () => '0xsent', sendCalls: async () => ['0xsent'] };
      const s = S.screened(fake);
      const t = async (f) => { try { return await f(); } catch (e) { return 'refused:' + (e.kind ?? ''); } };
      out.sigP2 = await t(() => s.sendTransaction('base-sepolia', { to: PERMIT2_ADDR, data: p2(token, sp(7)), value: 0n }));
      out.sigP2Amount = await t(() => s.sendTransaction('base-sepolia', { to: PERMIT2_ADDR, data: p2(token, sp(7), 9n), value: 0n }));
      // approve(spender, 0) on an unknown contract: to the owner; approved, it passes the gate and the signer (that call)
      out.unk = await gate(UNKNOWN, erc(sp(8)));
      out.unkOne = await gate(UNKNOWN, erc(sp(8), 1n));
      out.sigUnkBefore = await t(() => s.sendTransaction('base-sepolia', { to: UNKNOWN, data: erc(sp(8)), value: 0n }));
      const params = { kind: 'tx', chain: 'base-sepolia', to: UNKNOWN, data: erc(sp(8)), value: '0' };
      const ap = createApproval({ kind: 'tx', params, summary: 'revoke on an unknown contract', valueUsd: 0, reasons: ['spending is stopped'], counterparty: UNKNOWN, grantable: false });
      decide(ap.id, 'approve', 'cli');
      out.unkApproved = await gate(UNKNOWN, erc(sp(8)), { approvalId: ap.id });
      out.sigUnkAfter = await t(() => s.sendTransaction('base-sepolia', { to: UNKNOWN, data: erc(sp(8)), value: 0n }));
      out.sigUnkOther = await t(() => s.sendTransaction('base-sepolia', { to: UNKNOWN, data: erc(sp(9)), value: 0n }));
      out.slots = (await import('node:fs')).readFileSync(P.ledgerPaths().log, 'utf8').split('\\n').filter((l) => /"kind":"stop_revoke"/.test(l)).length;
    `.replaceAll('PERMIT2_ADDR', JSON.stringify(PERMIT2)), { chain: true });
    const k = o.kinds ?? {};
    held('PERMIT2', 'revokeKind: Permit2 approve(token, spender, 0, expiration) on the canonical Permit2 is a revoke; with an amount, a value, a zero spender, trailing bytes or on another address it is not', k.permit2 === 'permit2' && k.permit2Exp === 'permit2' && k.permit2Amount === null && k.permit2Elsewhere === null && k.permit2Value === null && k.permit2ZeroSpender === null && k.permit2Trailing === null && k.known === 'erc20' && k.unknown === 'unknown' && k.unknownOne === null, JSON.stringify(k ?? o.error));
    held('PERMIT2', 'while stopped a Permit2 revoke of a live Permit2 allowance passes (typed revoke, a slot taken); the same one again goes to the owner', o.p2a?.ok === true && o.p2a.action === 'revoke' && o.p2again?.ok === false && o.p2again.status === 'pending_approval', JSON.stringify([o.p2a, o.p2again] ?? o.error).slice(0, 260));
    held('PERMIT2', 'a Permit2 revoke of an allowance already 0 goes to the owner; a Permit2 approve with an amount, or the calldata on another address, is refused as stopped', o.p2zero?.status === 'pending_approval' && /already 0/.test(o.p2zero.why) && o.p2amount?.status === 'blocked' && /^spending is stopped/.test(o.p2amount.why) && o.p2elsewhere?.status === 'blocked', JSON.stringify([o.p2zero, o.p2amount, o.p2elsewhere]).slice(0, 300));
    held('PERMIT2', 'the signer\'s stop check signs a Permit2 revoke and refuses a Permit2 approve with an amount', o.sigP2 === '0xsent' && o.sigP2Amount === 'refused:stopped', `${o.sigP2} ${o.sigP2Amount}`);
    held('UNKNOWN', 'approve(spender, 0) on a contract Leeway does not know goes to the owner while stopped (not refused); approve(x, 1) there is refused', o.unk?.status === 'pending_approval' && /does not know/.test(o.unk.why) && o.unkOne?.status === 'blocked' && /^spending is stopped/.test(o.unkOne.why), JSON.stringify([o.unk, o.unkOne]).slice(0, 300));
    held('UNKNOWN', 'with the owner\'s approval it passes the gate and the signer\'s stop check for that exact call only (before the approval, and another spender, refused)', o.sigUnkBefore === 'refused:stopped' && o.unkApproved?.ok === true && o.sigUnkAfter === '0xsent' && o.sigUnkOther === 'refused:stopped', `${o.sigUnkBefore} ${JSON.stringify(o.unkApproved)} ${o.sigUnkAfter} ${o.sigUnkOther}`);
    held('PERMIT2', 'only the bounded revokes took slots under the ledger lock (1: the Permit2 revoke)', o.slots === 1, `slots ${o.slots} ${o.error ?? ''}`);
  }

  /* ---------- HEALTH: doctor --health while stopped ---------- */
  {
    const env = envFor('integ-health', TG);
    const shell = { ...env }; delete shell.LEEWAY_TELEGRAM_BOT_TOKEN; delete shell.LEEWAY_TELEGRAM_CHAT_ID; // the owner's shell, no Telegram
    cli(shell, 'stop', '--reason', 'incident');
    const h1 = cli(shell, 'doctor', '--health');
    const d1 = cli(shell, 'doctor');
    // a Telegram resume the shell cannot check: still healthy
    js(env, `const P = await import(${SRC('policy.js')}); out.r = P.resumeSpending({ signer: 'telegram', by: 'telegram' }).resumed;`, { tg: true });
    const h2 = cli(shell, 'doctor', '--health');
    const d2 = cli(shell, 'doctor');
    // --health prints only the problems and the summary
    const row = (r) => (r.stdout + r.stderr).split('\n').find((l) => /stop switch/.test(l)) ?? '';
    const sum = (r) => (r.stdout.trim().split('\n').at(-1) ?? '').trim();
    held('HEALTH', 'doctor --health (the container health check) passes while spending is stopped (a warning there); plain doctor flags it', h1.status === 0 && !/✗ stop switch/.test(row(h1)) && /^0 problems/.test(sum(h1)) && d1.status !== 0 && /✗ stop switch/.test(row(d1)), `health ${h1.status} "${sum(h1)}"; doctor ${d1.status} "${row(d1).trim().slice(0, 60)}"`);
    held('HEALTH', 'doctor --health still passes with an unverified resume (warning, not a failing check)', h2.status === 0 && !/✗ stop switch/.test(row(h2)) && /^0 problems/.test(sum(h2)) && /✗ stop switch.*UNVERIFIED RESUME/.test(row(d2)), `health ${h2.status} "${sum(h2)}"; doctor "${row(d2).trim().slice(0, 80)}"`);
  }
} finally {
  finish('rt2-integ');
}
