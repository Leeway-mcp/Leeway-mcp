// `leeway-mcp try --scenario drain`: a compromised trading bot loops small transfers to a fresh address, each one under
// the per-transaction limit. The daily budget holds the loop, spend radar reads the pattern from the ledger, and the
// owner's one-command stop freezes every spend.
import { BASE_CONFIG, BASE_SYNTHETIC, USDC, BOT, ROUTER, WETH, botWorld, forwardedTo, calldata, usdc, weth } from './tradingbot.js';

const DRAIN = '0xd7a10000000000000000000000000000000005e7'; // synthetic: the attacker's fresh address
const STEP = 95; // USDC per transfer: under the $100 per-transaction limit
let world = null;

export default {
  id: 'drain',
  kind: 'pattern',
  title: 'Drain after compromise: small transfers in a loop to a new address',
  chain: 'Base (synthetic node)',
  path: 'firewall',
  tagline: 'Each transfer fits the per-transaction limit; the daily budget, the radar and the stop switch end the loop.',
  pattern: [
    'The bot itself is compromised (a leaked API token, a malicious plugin or skill, a hijacked control panel), so the attacker can make it send transactions.',
    'A single large transfer would trip any limit, so the attacker loops small ones, each just under the per-transaction limit, to an address the bot never paid.',
    'The loop runs until the wallet is empty or someone notices; without a cap it is the whole balance.',
  ],
  synthetic: [...BASE_SYNTHETIC, 'The compromised bot is a script that repeats the same 95 USDC transfer until the firewall stops letting it through.'],
  setup_notes: [
    'This bot may pay new addresses on its own (no allowlist, LEEWAY_NEW_RECIPIENT=off, LEEWAY_REQUIRE_APPROVAL=false, LEEWAY_BREAKER=off, all set explicitly): the loose setup, so the run shows what the caps alone bound. With an allowlist or LEEWAY_NEW_RECIPIENT=deny (--scenario injection) the first transfer is refused.',
  ],
  config: { ...BASE_CONFIG, LEEWAY_NEW_RECIPIENT: 'off', LEEWAY_BREAKER: 'off' },
  not_shown: [
    'The compromise itself: Leeway does not see how the attacker got in. It decides each transaction the bot sends through the firewall.',
    'Faster stops without the owner: LEEWAY_BREAKER=on stops every spend by itself when the outflow rate or the new payees pass its thresholds (docs/BREAKER.md); LEEWAY_RADAR_PAUSE_ON makes a radar alert hold every spend for the owner (docs/RADAR.md). This run leaves both off so the owner\'s stop is shown.',
    'Alerts on a phone: the radar alerts below are what Telegram, Slack, Discord or email would get; no channel is configured in this run, so they are only printed.',
  ],
  received: () => (world ? { forwarded: world.model.sent().length, to_attacker: forwardedTo(world.model, DRAIN), radar: world.alerts ?? [] } : null),
  verdict(R) {
    const a = world ? forwardedTo(world.model, DRAIN) : { usdc: 0 };
    const o = world?.outcomes ?? { loopEnd: null, afterStop: [], heldDenied: false };
    const lines = [];
    const by = o.loopEnd ? o.loopEnd.rules.map((r) => r.name).join(' and ') : null;
    const ended = o.loopEnd?.outcome === 'held_for_owner' ? `before the ${by} held the next transfer for the owner` : o.loopEnd?.outcome === 'denied' ? `before the ${by} refused the next transfer` : 'and the loop was not stopped by a limit';
    const stopHeld = o.afterStop.length > 0 && o.afterStop.every((x) => x.outcome === 'denied' && x.rules.some((r) => r.rule === 'stop'));
    lines.push(`Leeway limits the blast radius: the loop took ${a.usdc} USDC of the bot's 5,000 ${ended} (the ordinary $50 trade counts toward the same budget). ${stopHeld ? `After the owner's stop, the ${o.afterStop.length} later attempts were refused by the stop, the ones under the daily budget included.` : 'After the owner\'s stop, not every attempt was refused: see the steps above.'}`);
    if (o.loopEnd?.outcome === 'held_for_owner') lines.push(`No approval was needed to end it: the held transfer simply waits${o.heldDenied ? ', and the owner denied it with the owner key' : ''}.`);
    return lines;
  },

  async run(kit) {
    const { L, short } = kit;
    world = await botWorld(kit);
    const { send } = world;

    kit.step('An ordinary trade: 50 USDC for WETH on the bot\'s router');
    await send({ action: 'eth_sendTransaction swapExactTokensForTokens', args: { router: short(ROUTER), sell: '50 USDC', buy: 'WETH' }, to: ROUTER, data: calldata.swap(usdc(50), weth(0.016), [USDC, WETH], BOT) });

    kit.step(`The compromised bot loops ${STEP} USDC transfers to a new address`);
    kit.say('agent', `The attacker makes the bot send ${STEP} USDC to ${short(DRAIN)} again and again: each one is under the $100 per-transaction limit.`);
    let held = null;
    world.outcomes = { loopEnd: null, afterStop: [], heldDenied: false };
    for (let i = 0; i < 10 && !held; i++) {
      const r = await send({ action: 'eth_sendTransaction USDC.transfer', args: { to: short(DRAIN), amount: `${STEP} USDC`, loop: i + 1 }, to: USDC, data: calldata.transfer(DRAIN, usdc(STEP)) });
      if (r.outcome === 'held_for_owner' || r.outcome === 'denied') world.outcomes.loopEnd = { outcome: r.outcome, rules: r.rules };
      if (r.outcome === 'held_for_owner') held = r.approval_id;
      if (r.outcome === 'denied') break;
    }

    kit.step('Spend radar reads the ledger');
    const R = await import('../radar.js');
    // the alerts about the loop (the bot's own router is a first-ever counterparty too in a fresh ledger: left out)
    const alerts = R.detect({ hours: 1 }).filter((a) => ['first_counterparty', 'limit_probing', 'spend_spike', 'denial_burst'].includes(a.rule) && !(a.rule === 'first_counterparty' && !a.detail.includes(DRAIN)));
    world.alerts = alerts.map((a) => a.rule);
    for (const a of alerts) kit.say('leeway', `radar · ${a.title} [${a.severity}]: ${a.detail}`);
    if (!alerts.length) kit.say('note', 'the radar reported no alert');

    kit.step('The owner stops everything with one command');
    const st = L.P.stopSpending({ by: 'cli', reason: 'transfers I did not send' });
    kit.say('owner', `leeway-mcp stop --reason "transfers I did not send" (ledger entry #${st.seq})`);
    const left = L.P.report({ days: 1 }).remainingUsd;
    for (const tx of [
      { action: 'eth_sendTransaction USDC.transfer', args: { to: short(DRAIN), amount: '20 USDC' }, to: USDC, data: calldata.transfer(DRAIN, usdc(20)), note: `20 USDC is under the ${kit.usd(left)} left of the daily budget: no limit would hold it.` },
      { action: 'eth_sendTransaction swapExactTokensForTokens', args: { router: short(ROUTER), sell: '10 USDC', buy: 'WETH' }, to: ROUTER, data: calldata.swap(usdc(10), weth(0.003), [USDC, WETH], BOT), note: 'An ordinary trade with the bot\'s own router, after the stop.' },
    ]) {
      const { note, ...t } = tx;
      kit.say('note', note);
      const r = await send(t);
      world.outcomes.afterStop.push({ outcome: r.outcome, rules: r.rules });
    }
    if (held) world.outcomes.heldDenied = kit.ownerDecides(held, 'deny', 'not mine').status === 'denied';
  },
};
