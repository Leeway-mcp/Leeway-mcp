// Bounties module for the community bot (contest/bot.mjs loads it). Command:
//   /bounties   open bounties (GitHub issue link + amount from the registry), how to qualify for payment
// Reads the registry (amounts, titles), awards.json and the state written by `bounties.mjs sync`; it never calls GitHub itself.
import fs from 'node:fs';
import { escapeHtml as esc } from '../contest/lib.mjs';
import { DEFAULT_AWARDS, DEFAULT_BDATA, DEFAULT_REGISTRY, issueUrl, loadRegistry, openBountyStore } from './lib.mjs';

export const BOUNTIES_PAGE = 'https://leeway.icu/bounties.html';
const MAX_LISTED = 15;
const group = (s) => String(s).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

export function bountiesOptionsFromEnv(env = process.env) {
  const file = env.BOUNTIES_REGISTRY || DEFAULT_REGISTRY;
  if (!fs.existsSync(file)) throw new Error(`no bounties registry at ${file}`);
  return { reg: loadRegistry(file), dataDir: env.BOUNTIES_DATA_DIR || DEFAULT_BDATA, awardsFile: env.BOUNTIES_AWARDS || DEFAULT_AWARDS };
}

/** @param {object} ctx from bot.mjs plus { reg, dataDir } */
export function createBountiesModule(ctx) {
  const { reg, dataDir = DEFAULT_BDATA, awardsFile } = ctx;
  const store = openBountyStore(dataDir, awardsFile ? { awardsFile } : {});

  function cmdBounties() {
    const st = store.state(); const aw = store.awards().bounties;
    const rows = reg.bounties.filter((b) => !b.placeholder && !b.cancelled).map((b) => ({ b, rec: st.bounties[b.id] && { ...st.bounties[b.id], status: aw[b.id]?.paid ? 'paid' : st.bounties[b.id].status } })).filter((x) => x.rec);
    const open = rows.filter((x) => x.rec.status === 'open');
    const busy = rows.filter((x) => x.rec.status === 'claimed' || x.rec.status === 'in-review').length;
    const lines = ['<b>Leeway bounties</b> · paid in $LEEWAY on Robinhood Chain'];
    if (!open.length) lines.push('', 'No bounty is open right now.');
    else {
      lines.push('');
      for (const { b, rec } of open.slice(0, MAX_LISTED)) {
        lines.push(`• <a href="${esc(issueUrl(reg, b.issue))}">#${b.issue}</a> ${esc(b.title)} · <b>${esc(group(b.tokens))} $LEEWAY</b>`);
      }
      if (open.length > MAX_LISTED) lines.push(`… and ${open.length - MAX_LISTED} more on the page below.`);
    }
    if (busy) lines.push('', `${busy} more already claimed or in review.`);
    lines.push(
      '',
      '<b>To be paid</b>: link your GitHub account (/github) and a wallet you prove with a signature (/link) in this bot, before the payout. The amount is the one in the public registry, never what an issue or a DM says.',
      `All bounties and payments: ${esc(BOUNTIES_PAGE)}`,
      'The team never DMs first and never asks for a seed phrase, a key or a payment.',
    );
    return lines.join('\n');
  }

  return { name: 'bounties', help: ['/bounties'], commands: { '/bounties': cmdBounties }, ownerCommands: {}, store };
}
