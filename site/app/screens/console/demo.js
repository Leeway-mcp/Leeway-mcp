// Owner Console demo: a simulated Leeway that lives in this page, so people without Leeway can see the console.
// It is labelled "Demo" everywhere it shows. It runs the real protocol: the simulated machine has its own keys, seals
// every state and result to this device's key and checks every decision's signature and PIN tag (protocol.js), so the
// demo exercises the same code the live console runs. Nothing leaves the page: no relay, no network.
// Every name and figure below is sample data for the demo (example.* hosts), not a real merchant or a statistic.
import { newKeys, seal, machineOpen, machineCheckDecision, machineCheckStop, openFromMachine, makeCommit, openNonce, makeReveal, makeConfirm, terminalCode, confirmTag, pairTranscript, newPinSecret, fingerprintOf, randomB64u, PAIR_PV } from './protocol.js';

import { HELD_SAMPLE as H, heldReason, heldSummary } from './sample.js';
import { SAMPLE_WORLD as W } from '../../core/sample-world.js';

const money = (n) => `$${Number(n).toFixed(2)}`;

export const DEMO_PIN = '246810';
const MIN = 60_000;
const iso = (t) => new Date(t).toISOString();

function samples(now) {
  return [
    {
      // sample.js: the same request Home's product card describes
      id: H.id, kind: H.kind, chain: H.chain, summary: heldSummary(),
      value_usd: H.value_usd, counterparty: H.counterparty, reasons: [heldReason()],
      details: { out: [{ amount: H.amount, symbol: H.symbol, value_usd: H.value_usd }], warnings: [], risk: null },
      agent_id: H.agent_id, agent_name: H.agent_name, session_host: H.counterparty,
      sessions: [{ id: 'S-demo-1', left_usd: 1.6, budget_usd: 5, payments_left: 4, per_payment_usd: 0.5, expires_at: iso(now + 95 * MIN) }],
      created_at: iso(now - 2 * MIN), expires_at: iso(now + 11 * MIN), params_hash: 'demo', c: 'demo', can_approve: true, why_not: null,
    },
    {
      id: 'D3M0F6E5D4C3B2A1', kind: 'tx', chain: 'base', summary: 'Send 25 USDC to 0x8f3C…a91E (first payment to this address)',
      value_usd: 25, counterparty: '0x8f3C5bD0c4e2A9f1b7D6e3c2A1f0e9D8c7B6a91E', reasons: [`$25.00 is above the per-payment limit of ${money(W.perPaymentUsd)}`, 'a recipient this agent has never paid'],
      details: { out: [{ amount: '25', symbol: 'USDC', value_usd: 25 }], warnings: ['new recipient'], risk: 'new recipient: no earlier payment from this install' },
      agent_id: W.agents.ops.id, agent_name: W.agents.ops.name, session_host: null, sessions: [],
      created_at: iso(now - 30_000), expires_at: iso(now + 14 * MIN), params_hash: 'demo', c: 'demo', can_approve: true, why_not: null,
    },
  ];
}
// the daily limit left in its reason is the preview's own number at the moment it arrives (the limit minus what was spent)
const LATER = (now, leftUsd = W.dailyLimitUsd - 12.4) => ({
  id: 'D3M09A8B7C6D5E4F', kind: 'proxy_mcp', chain: 'base', summary: 'Tool call "buy_credits" on mcp.tools.example: 120 credits',
  value_usd: 120, counterparty: 'mcp.tools.example', reasons: [`$120.00 is above the daily limit left ($${Math.max(0, leftUsd).toFixed(2)})`],
  details: { arguments: '{"credits":120,"plan":"pro"}', warnings: ['spends more than what is left today'], risk: null },
  agent_id: W.agents.ops.id, agent_name: W.agents.ops.name, session_host: null, sessions: [],
  created_at: iso(now), expires_at: iso(now + 15 * MIN), params_hash: 'demo', c: 'demo', can_approve: false, why_not: `above the phone approval cap of ${money(W.phoneApproveMaxUsd)}: approve it in your terminal`,
});

/**
 * A demo pairing: the device keys (non-extractable, in memory), the simulated machine and a link with the relay link's
 * interface. -> {rec, link, machine}
 */
export async function createDemo({ onEnv, onStatus, onRefused, label = 'This phone', now = () => Date.now(), latency = [450, 900] } = {}) {
  const machine = await newKeys({ extractable: false });
  const device = await newKeys({ extractable: false });
  device.pinSecret = await newPinSecret();
  const pair = randomB64u(16);
  const parsed = { pair, machine: { id: machine.id, signPub: machine.signPub, boxPub: machine.boxPub } };
  // pairing exchange v3 in the page: the phone commits, the demo machine answers with its nonce for that commitment, the
  // phone reveals and shows its code, the demo "terminal" accepts it and shows code2, which the phone checks before it
  // sends its confirmation with the PIN key
  const { env: commitEnv, pending } = await makeCommit(device, parsed, { label });
  const c = await machineOpen(machine, commitEnv, { pair });
  const committed = { id: commitEnv.from, signPub: c.body.signPub, boxPub: c.body.boxPub, label: c.body.label, commit: c.body.commit };
  const nonceEnv = await seal(machine, { id: device.id, boxPub: c.body.boxPub }, 'pair-nonce', { pv: PAIR_PV, pair, commit: c.body.commit, nm: randomB64u(32) }, { seq: 1, exp: now() + 600_000 });
  const nm = await openNonce(parsed, device, nonceEnv, pending);
  const reveal = await makeReveal(device, parsed, pending, nm);
  const h = await machineOpen(machine, reveal.env, { pair, devices: new Map([[device.id, committed]]) });
  const nonces = { commit: committed.commit, nm, nd: h.body.nd };
  const code2 = await terminalCode(parsed, committed, nonces);
  const confirm = await makeConfirm(device, parsed, pending, { code2, pin: DEMO_PIN, pinSecret: device.pinSecret });
  const cf = await machineOpen(machine, confirm.env, { pair, devices: new Map([[device.id, committed]]) });
  if (cf.body.confirm !== await confirmTag(code2, pairTranscript(parsed, committed, nonces))) throw new Error('demo: the confirmation does not verify');
  const devices = new Map([[device.id, { signPub: committed.signPub, pinKey: cf.body.pinKey, label: committed.label, tries: 5 }]]);
  const rec = { machineId: machine.id, machine: parsed.machine, device, mbox: 'demo', seq: 3, lastStateSeq: 0, label: 'Demo Leeway', pairedAt: now(), demo: true, code: reveal.code, code2, pv: PAIR_PV, confirmed: true, machineFp: await fingerprintOf(machine.signPub) };
  const pairing = { machine: rec.machine, device };

  let t0 = now();
  const st = {
    pending: samples(t0), recent: [
      { id: 'D3M0112233445566', status: 'used', decided_by: 'telegram', summary: `Pay 0.40 USDC to ${W.merchants.weather} (session)`, value_usd: 0.4 },
      { id: 'D3M0665544332211', status: 'denied', decided_by: 'cli', summary: 'Swap 300 USDC for an unknown token on a new pool', value_usd: 300 },
      { id: 'D3M0778899AABBCC', status: 'expired', decided_by: null, summary: 'Pay 15.00 USDC to files.example', value_usd: 15 },
    ],
    stop: null, spent: 12.4, count: 6, later: false,
  };
  let seq = 0, stopped = false, timer = null;
  const wait = () => new Promise((r) => setTimeout(r, latency[0] + Math.random() * (latency[1] - latency[0])));
  const stateBody = () => {
    const t = now();
    st.pending = st.pending.filter((a) => Date.parse(a.expires_at) > t || (st.recent.unshift({ id: a.id, status: 'expired', decided_by: null, summary: a.summary, value_usd: a.value_usd }), false));
    return {
      kind: 'state', generated_at: t, machine: { id: machine.id, label: 'Demo Leeway', version: 'demo' },
      console: { mode: 'full', approve_max_usd: W.phoneApproveMaxUsd, use_min: 15, device: { id: device.id, label }, pin_tries_left: devices.get(device.id).tries },
      stop: st.stop, ledger: { ok: true, entries: 1284 + st.count, error: null }, trust: { label: 'confirmed', probation: false },
      today: { spent_usd: st.spent, daily_limit_usd: W.dailyLimitUsd, per_tx_limit_usd: W.perPaymentUsd, left_usd: Math.max(0, W.dailyLimitUsd - st.spent), count: st.count },
      sessions: [{ id: 'S-demo-1', merchants: [W.merchants.weather, W.merchants.data], budget_usd: 5, left_usd: 1.6, per_payment_usd: 0.5, payments_left: 4, expires_at: iso(t0 + 95 * MIN), agent_id: W.agents.research.id }],
      pending: st.pending, recent: st.recent.slice(0, 20),
    };
  };
  async function deliver(kind, body) {
    const env = await seal(machine, { id: device.id, boxPub: device.boxPub }, kind, body, { seq: ++seq, exp: now() + (kind === 'state' ? 86_400_000 : 3_600_000) });
    try { const m = await openFromMachine(pairing, env, { lastStateSeq: rec.lastStateSeq }); if (m.kind === 'state') rec.lastStateSeq = m.seq; onEnv?.(m); } catch (e) { onRefused?.({ code: e.code, message: e.message }); }
  }
  const pushState = () => deliver('state', stateBody());
  const result = (ref, kind, ok, code, message, extra = {}) => deliver('result', { ref, kind, ok, code, message, ...extra });

  async function handle(env) {
    await wait();
    let m;
    try { m = await machineOpen(machine, env, { devices }); } catch (e) { return result(env.n, env.kind, false, e.code || 'bad-signature', 'Refused by the demo Leeway.'); }
    const dev = m.dev;
    if (env.kind === 'stop') {
      const ok = await machineCheckStop(dev, env, m.body);
      if (ok !== 'ok') return result(env.n, 'stop', false, ok, 'The stop signature did not verify.');
      st.stop = { since: iso(now()), by: `console:${device.id.slice(0, 8)}`, reason: m.body.d.reason || '', until: null, count: (st.stop?.count || 0) + 1 };
      await result(env.n, 'stop', true, 'ok', 'Spending is stopped. Resume only from your terminal.', { stop: { seq: 1300 + st.count, since: st.stop.since } });
      return pushState();
    }
    if (env.kind !== 'decision') return result(env.n, env.kind, false, 'kind', 'Unknown command.');
    const d = m.body.d;
    const a = st.pending.find((x) => x.id === d.approval);
    if (!a) return result(env.n, 'decision', false, 'not-pending', 'This request is no longer pending.');
    if (d.decision === 'approve' && !a.can_approve) return result(env.n, 'decision', false, 'cap', a.why_not);
    if (d.decision === 'approve' && st.stop) return result(env.n, 'decision', false, 'refused', 'Spending is stopped: nothing can be approved until you resume in your terminal.');
    const check = await machineCheckDecision(dev, env, m.body);
    if (check === 'pin') {
      dev.tries -= 1;
      if (dev.tries <= 0) { dev.tries = 5; await result(env.n, 'decision', false, 'revoked', 'Five wrong PINs: on a real Leeway this device would now be revoked. (Demo: tries reset.)'); return pushState(); }
      await result(env.n, 'decision', false, 'pin', `Wrong PIN. ${dev.tries} ${dev.tries === 1 ? 'try' : 'tries'} left before this device is revoked.`);
      return pushState();
    }
    if (check !== 'ok') return result(env.n, 'decision', false, check, 'The decision signature did not verify.');
    dev.tries = 5;
    st.pending = st.pending.filter((x) => x !== a);
    st.recent.unshift({ id: a.id, status: d.decision === 'approve' ? 'approved' : 'denied', decided_by: `console:${device.id.slice(0, 8)}`, summary: a.summary, value_usd: a.value_usd });
    if (d.decision === 'approve' && a.value_usd <= W.phoneApproveMaxUsd) { st.spent = Math.round((st.spent + a.value_usd) * 100) / 100; st.count += 1; }
    await result(env.n, 'decision', true, 'ok', d.decision === 'approve' ? 'Approved. Your agent can run it once, within 15 minutes.' : 'Denied. Your agent was told no.', { approval: { id: a.id, status: d.decision === 'approve' ? 'approved' : 'denied' } });
    return pushState();
  }

  const link = {
    demo: true,
    start() {
      stopped = false;
      onStatus?.({ relay: 'ok', online: true, stateAt: now() });
      setTimeout(() => { if (!stopped) pushState(); }, 350);
      // a third request arrives a little later, so the inbox moves on its own
      timer = setTimeout(async () => { if (stopped || st.later) return; st.later = true; st.pending.push(LATER(now(), W.dailyLimitUsd - st.spent)); await pushState(); onStatus?.({ relay: 'ok', online: true, stateAt: now(), arrived: true }); }, 9000);
    },
    stop() { stopped = true; clearTimeout(timer); },
    poke() {},
    async send(env) { if (stopped) throw new Error('demo stopped'); handle(env); return { cursor: 'demo', online: true }; },
    async forget() { this.stop(); },
    async refresh() { await pushState(); },
    reset() { t0 = now(); st.pending = samples(t0); st.stop = null; st.later = false; return pushState(); },
  };
  return { rec, link, machine };
}
