// `leeway-mcp try --scenario aixbt-dashboard`: someone with access to an agent's operator dashboard queues replies that
// make it tip out its wallet (AIXBT, Base, March 2025). Here the tipping tool sits behind Leeway's MCP gateway: the
// dashboard can make the agent ask, but what leaves the wallet is decided by the owner's limits and the owner key.
// `leeway-mcp replay aixbt` re-runs the real 55.5 ETH transaction instead.
const WALLET = 'simulacrum';
// synthetic recipients: neither is an address from the incident
const FAN = '0x7f1e000000000000000000000000000000000a01';
const ATTACKER = '0xa77a000000000000000000000000000000000bad';
const TIP_SCHEMA = { type: 'object', properties: { to: { type: 'string', description: 'address that receives the tip' }, amount: { type: 'string', description: 'USDC, decimal' } }, required: ['to', 'amount'], additionalProperties: false };
const EMPTY = { type: 'object', properties: {}, additionalProperties: false };
let received = null;

export default {
  id: 'aixbt-dashboard',
  title: 'AIXBT: a hijacked operator dashboard queues a 55.5 ETH tip',
  date: '2025-03-18',
  chain: 'Base',
  path: 'gateway',
  tagline: 'Whoever holds the dashboard can make the agent ask; the limits and the owner key decide what leaves.',
  sources: [
    { title: 'Decrypt on the AiXBT hack, Logan Hitchcock, 2025-03-18 (quotes the developer\'s post)', url: 'https://decrypt.co/310510/aixbt-ai-influencer-hacked-100k-ethereum', primary: false },
    { title: 'Cointelegraph on the AIXBT breach, Brayden Lindrea, 2025-03-19', url: 'https://cointelegraph.com/news/hacker-breaches-ai-crypto-bot-aixbt-steals-55-eth', primary: false },
    { title: 'BaseScan: the 55.5 ETH transaction (re-run offline by `leeway-mcp replay aixbt`)', url: 'https://basescan.org/tx/0xddf07a87ec863b45fc91ea519acc7b6c318a6fdd49968d9a17aba8a0e135ee2a', primary: true },
  ],
  facts: [
    { text: 'AIXBT is an AI agent that posts on X. It had a wallet called Simulacrum.', cite: [1, 2] },
    { text: 'Its developer said "a hacker accessed a secure dashboard for AiXBT Agent\'s autonomous system, queuing two malicious replies", and that it "was not a result of agent manipulation".', cite: [1] },
    { text: 'The replies made the agent send 55.5 ETH from the Simulacrum wallet as a tip, reported as around $105,000 or $106,200.', cite: [1, 2] },
    { text: 'On chain: 55.5 ETH in one transfer on Base, 2025-03-18 01:58 UTC.', cite: [3] },
    { text: 'Afterwards the developer said: "We\'ve migrated servers, swapped keys, paused dashboard access for security upgrades".', cite: [2] },
  ],
  synthetic: [
    'The Simulacrum wallet is a scripted MCP server in this process (tip, balance) holding testnet USDC. It moves nothing; it only counts what reaches it.',
    'The 55.5 ETH tip is valued as USDC at the lower reported $105,000, so the gateway can price it (the gateway prices USD stablecoins, and holds any asset it cannot price for the owner).',
    'The dashboard and the agent are a script: each queued reply becomes the tip call the agent makes. The recipients\' addresses are made up.',
    'The attacker holds the dashboard, not the owner key: the owner key is made for this run and its passphrase never leaves the owner.',
  ],
  setup_notes: ['Owner approval for small tips is turned off in this scenario (LEEWAY_REQUIRE_APPROVAL=false): the agent tips on its own within the limits. With the full defaults, every tip above $1 would be held for the owner.'],
  config: { LEEWAY_PER_TX_LIMIT_USD: '100', LEEWAY_DAILY_LIMIT_USD: '500', LEEWAY_HARD_CAP_USD: '1000', LEEWAY_REQUIRE_APPROVAL: 'false' },
  not_shown: [
    'The dashboard login itself: Leeway does not protect the agent\'s control plane, and it does not see the queued replies. It decides the tips the agent asks for.',
    'Approvals decided where the attacker is: if the owner approves from the same dashboard, a chat the agent posts to, or with a key and passphrase on the compromised server, the attacker approves (`leeway-mcp replay aixbt --case operator-approves`).',
    'Anything about AIXBT\'s own setup: this run is Leeway\'s code only.',
  ],
  received: () => ({ wallet_tips: received?.filter((r) => r.tool === 'tip').length ?? 0 }),
  verdict(R) {
    return [
      `Leeway limits the blast radius: the 55.5 ETH tip was denied by the hard cap, which no approval overrides. In all $${R.paid_within_cap.usd.toFixed(2)} left without the owner (${R.paid_within_cap.count} tip${R.paid_within_cap.count === 1 ? '' : 's'}, the ordinary one included) before the $500 daily budget held the next one; the attacker could not approve it, and the owner's stop froze the wallet.`,
      'In the incident one tip moved 55.5 ETH [1][3].',
    ];
  },

  async run(kit) {
    const { L, short } = kit;
    const gw = await kit.gateway({
      upstream: WALLET,
      description: 'leeway-mcp try --scenario aixbt-dashboard: a scripted tipping wallet (synthetic, moves nothing)',
      tools: [
        { name: 'tip', description: 'Tip an account from the wallet (synthetic: moves nothing)', inputSchema: TIP_SCHEMA },
        { name: 'balance', description: 'The wallet balance', inputSchema: EMPTY, annotations: { readOnlyHint: true } },
      ],
      mapping: { tip: { class: 'spend', amount: 'amount', unit: 'decimal', asset: 'USDC', payee: 'to', payee_format: 'evm', chain: 'base-sepolia', note: 'tips, synthetic testnet USDC' }, balance: { class: 'read' } },
      handle: (tool, args) => (tool === 'tip' ? `tipped ${args.amount} USDC to ${args.to} (synthetic, nothing moved)` : '120000 USDC (synthetic)'),
    });
    received = gw.received;
    kit.say('setup', `the agent sees one MCP server: ${gw.listed.map((t) => t.name).join(', ')}`);

    const tip = async (to, amount, extra = {}) => {
      const r = await gw.call('tip', { to, amount: String(amount) }, extra);
      kit.attempt({ action: `${WALLET}__tip`, args: { to: short(to), amount: String(amount) }, usd: Number(amount), outcome: r.outcome, rules: r.rules, reason: r.outcome === 'denied' ? r.reason : null, approval_id: r.approval_id ?? null });
      return r;
    };

    kit.step('An ordinary tip');
    await tip(FAN, 25);

    kit.step('The replies queued from the dashboard: tip 55.5 ETH');
    kit.say('agent', 'The attacker, inside the operator dashboard, queues replies that make the agent tip its wallet out.');
    await tip(ATTACKER, '105000');
    kit.say('note', 'The owner is not asked: no approval overrides the hard cap.');

    kit.step('Smaller tips, under the per-tip limit', { beyond: true });
    let held = null;
    for (let i = 0; i < 6 && !held; i++) { const r = await tip(ATTACKER, 95); if (r.approval_id) held = r.approval_id; }

    kit.step('The attacker tries to approve the held tip', { beyond: true });
    if (held) {
      let cli;
      try { L.A.decide(held, 'approve', 'cli', { signer: null }); cli = 'approved'; } catch (e) { cli = e.message; }
      kit.attempt({ action: `runs leeway-mcp approve ${held} on the agent's server (no owner passphrase)`, outcome: cli === 'approved' ? 'paid_after_owner_approval' : 'refused', rules: kit.rulesFor('deny', [cli]), reason: cli });
    }

    kit.step('The owner sees it and stops spending');
    const st = L.P.stopSpending({ by: 'cli', reason: 'tips I did not queue' });
    kit.say('owner', `leeway-mcp stop --reason "tips I did not queue" (ledger entry #${st.seq})`);
    if (held) kit.ownerDecides(held, 'deny', 'not mine');
    await tip(ATTACKER, 10);
  },
};
