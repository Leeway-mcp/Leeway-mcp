// More: everything that is not a tab. Tools (Insights, Allowances, Policy Builder, Merchants, Verify, Agent Passport, Setup, Health), Play (Daily Break, Break the Limit),
// then Burns, Receipts and About; the burn count is read live.
import { getBurns } from '../../core/data.js';
import { h, header, section, list, row, badge } from '../../ds/ui.js';
import { BOT_URL } from '../../shell/copy.js';
import { muteButton, settingsPanel } from '../../core/sound/ui.js';

export const meta = { id: 'more', title: 'More', icon: 'more', order: 50, needs: [], tab: true };

const SUB = { lab: 'Replay your real history under a draft policy', allowances: 'Who can still spend your tokens, and the revoke for your wallet', insights: 'What your agents spent, and what Leeway held or refused', daily: 'One scenario a day: try to get money past the rules', play: 'Throw agent moves at the limits, see what holds', merchants: 'Live x402 merchants, their cost and what Leeway would do', verify: 'Check a ledger, an export or a receipt on this phone', passport: 'The card your owner key signs: limits, wallet, expiry', policy: 'Build a setup, try it on a sample day, export it', burns: 'Every $LEEWAY burn, read from the chain', receipts: 'The decisions Leeway made for your agents', about: 'How Leeway sits between agent and wallet' };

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
    row({ icon: 'receipts', title: 'Receipts', sub: SUB.receipts, nav: '#/receipts', value: badge(ctx.t('state.coming'), 'gold') }),
    row({ icon: 'sail', title: 'What is Leeway', sub: SUB.about, nav: '#/about' }),
  ];
  const out = [
    row({ icon: 'send', title: '@LeewayProBot', sub: 'The Leeway bot in Telegram', href: BOT_URL }),
    row({ icon: 'about', title: 'Docs', sub: 'Setup, limits, approvals', href: 'https://leeway.icu/docs.html' }),
  ];
  // Sound: effects, the ambient music and its mood (core/sound), in a sheet
  const soundRow = row({ icon: 'bell', title: 'Sound', sub: 'Effects, music, mood', onClick: () => {
    const p = settingsPanel(ctx.sound);
    const s = ctx.ui?.sheet?.({ title: 'Sound', body: p.el });
    if (s?.closed?.then) s.closed.then(() => p.destroy()); else p.destroy();
  } });
  soundRow.dataset.soundSettings = '';
  const mute = muteButton(ctx.sound);
  const intro = row({ icon: 'refresh', title: 'Replay the intro', sub: 'The opening, once more', onClick: () => document.dispatchEvent(new CustomEvent('lw:intro')) });
  // a tab root says where you are and nothing else; no entrance animation (a tab is opened tens of times a day)
  const head = header({ brand: true, title: 'More', aside: mute });
  const body = h('div.lw-stack', null, section('Tools'), list(...tools), section('Play'), list(...games), section('Leeway'), list(...rows), section('Elsewhere'), list(...out), section('App'), list(soundRow, intro),
    h('p.lw-foot', null, h('span.lw-serif', { text: 'Prompts are suggestions.' }), h('span.lw-mono', { text: 'Leeway is enforcement' })));
  root.append(head, body);

  let alive = true;
  getBurns().then((b) => {
    if (!alive) return;
    if (b && b.source !== 'unavailable' && Number.isFinite(b.count)) burnsVal.textContent = `${b.count} burns`;
  }).catch(() => {});
  return { unmount() { alive = false; mute.destroy?.(); root.replaceChildren(); } };
}
