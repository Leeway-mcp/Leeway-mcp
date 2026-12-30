// More: everything that is not a tab. Tools (Insights, Allowances, Policy Builder, Policy Lab, x402 Market, Verify, Agent Passport, Setup, Health),
// Play (Daily Break, Break the Limit), then Burns and About (Receipts is not listed until it has data), and the App section (Settings: sound, the weekly
// summary, privacy; the intro); the burn count is read live.
import { getBurns } from '../../core/data.js';
import { h, header, section, list, row } from '../../ds/ui.js';
import { BOT_URL } from '../../shell/copy.js';
import { muteButton } from '../../core/sound/ui.js';

export const meta = { id: 'more', title: 'More', icon: 'more', order: 50, needs: [], tab: true };

const SUB = { lab: 'Replay your real history under a draft policy', allowances: 'Who can spend your tokens (the Check tab\u2019s Allowances), and the revoke for your wallet', insights: 'What your agents spent, and what Leeway held or refused', daily: 'One scenario a day: try to get money past the rules', play: 'Throw agent moves at the limits, see what holds', merchants: 'Paid APIs from Leeway\u2019s x402 index, their cost and what Leeway would do', verify: 'Check a ledger, an export or a receipt on this phone', passport: 'The card your owner key signs: limits, wallet, expiry', policy: 'Build a setup, try it on a sample day, export it', burns: 'Every $LEEWAY burn, read from the chain', receipts: 'The decisions Leeway made for your agents', about: 'How Leeway sits between agent and wallet', settings: 'Sound, the two weekly summaries, privacy' };

export function mount(root, ctx) {
  const burnsVal = h('span.lw-mono.scr-more__v');
  const tools = [
    row({ icon: 'chart', title: 'Insights', sub: SUB.insights, nav: '#/insights' }),
    row({ icon: 'shield', title: 'Allowances', sub: SUB.allowances, nav: '#/guard' }),
    row({ icon: 'file', title: 'Policy Builder', sub: SUB.policy, nav: '#/policy' }),
    row({ icon: 'flask', title: 'Policy Lab', sub: SUB.lab, nav: '#/lab' }),
    row({ icon: 'store', title: 'x402 Market', sub: SUB.merchants, nav: '#/merchants' }),
    row({ icon: 'seal', title: 'Verify', sub: SUB.verify, nav: '#/verify' }),
    row({ icon: 'passport', title: 'Agent Passport', sub: SUB.passport, nav: '#/passport' }),
    row({ icon: 'spark', title: 'Setup', sub: 'Protect your agent in 2 minutes', nav: '#/setup' }),
    row({ icon: 'ok', title: 'Health', sub: 'Your doctor output, scored, with the fixes', nav: '#/health' }),
  ];
  const games = [
    row({ icon: 'bolt', title: 'Daily Break', sub: SUB.daily, nav: '#/daily' }),
    row({ icon: 'play', title: 'Break the Limit', sub: SUB.play, nav: '#/play' }),
  ];
  const rows = [
    row({ icon: 'burns', title: 'Burns', sub: SUB.burns, nav: '#/burns', value: burnsVal }),
    // Receipts (#/receipts) stays routable but is not listed until it has real data (a "Coming" row is a dead end)
    row({ icon: 'sail', title: 'What is Leeway', sub: SUB.about, nav: '#/about' }),
  ];
  const out = [
    row({ icon: 'send', title: '@LeewayProBot', sub: 'The Leeway bot in Telegram', href: BOT_URL }),
    row({ icon: 'about', title: 'Docs', sub: 'Setup, limits, approvals', href: 'https://leeway.icu/docs.html' }),
  ];
  const settings = row({ icon: 'gear', title: 'Settings', sub: SUB.settings, nav: '#/settings' });
  const mute = muteButton(ctx.sound);
  const intro = row({ icon: 'refresh', title: 'Replay the intro', sub: 'The opening, once more', onClick: () => document.dispatchEvent(new CustomEvent('lw:intro')) });
  // a tab root says where you are and nothing else; no entrance animation (a tab is opened tens of times a day)
  const head = header({ brand: true, title: 'More', aside: mute });
  const body = h('div.lw-stack', null, section('Tools'), list(...tools), section('Play'), list(...games), section('Leeway'), list(...rows), section('Elsewhere'), list(...out), section('App'), list(settings, intro),
    h('p.lw-foot', null, h('span.lw-serif', { text: 'Prompts are suggestions.' }), h('span.lw-mono', { text: 'Leeway is enforcement' })));
  root.append(head, body);

  let alive = true;
  getBurns().then((b) => {
    if (!alive) return;
    if (b && b.source !== 'unavailable' && Number.isFinite(b.count)) burnsVal.textContent = `${b.count} burns`;
  }).catch(() => {});
  return { unmount() { alive = false; mute.destroy?.(); root.replaceChildren(); } };
}
