// Holder-gated chat module for the community bot (contest/bot.mjs loads it). Commands:
//   /holder                      use your proven wallet (here or from the quests /link signature) to get an invite
//   /holder 0xWallet             get a one-time message to sign with that wallet
//   /holder 0xWallet 0xSig       prove the wallet; if it holds at least minHoldTokens $LEEWAY now, get a single-use,
//                                short-lived invite link to the private holders chat (sent only in this private chat)
//   owner: /holders              counts only (never names or ids)
// chat_member updates: a join through one of our links by anyone other than the user it was made for is undone.
// Private data (Telegram ids, wallets, invite links) lives in holders/data/ (gitignored) and is never published.
import { verifyMessage } from 'viem';
import { checkWallet, escapeHtml as esc, shortAddr } from '../contest/lib.mjs';
import { walletCode, SIGNATURE_NOTICE } from '../quests/bot-module.mjs';
import {
  ACTIVE, DEFAULT_HCONFIG, DEFAULT_HDATA, counts, fmtTokens, holdersExcluded, isMemberStatus, kickWithoutBan, linkHash, loadHoldersConfig,
  makeBalanceReader, openHolderStore,
} from './lib.mjs';

const lc = (s) => String(s).toLowerCase();
const isoAt = (ms) => new Date(ms).toISOString();
/**
 * The exact message the user signs (EIP-191). Its prefix differs from the quests message, so a signature made for one
 * can never be replayed for the other; it binds the wallet, a one-time code and the Telegram user id.
 */
export const holderMessage = (wallet, code, telegramId) => `Leeway holders chat: I own ${wallet} · code ${code} · telegram ${telegramId}`;

export function holdersOptionsFromEnv(env = process.env) {
  const hcfg = loadHoldersConfig(env.HOLDERS_CONFIG || DEFAULT_HCONFIG, env);
  return { hcfg, dataDir: env.HOLDERS_DATA_DIR || DEFAULT_HDATA, chain: makeBalanceReader({ rpcUrl: env.HOLDERS_RPC || hcfg.rpc, token: hcfg.token, chainId: hcfg.chainId }) };
}

/**
 * @param {object} ctx from bot.mjs ({ api, reply, now, log, isOwner, questsStore? }) plus { hcfg, dataDir, chain }
 *   chain: { balanceOf(address) -> bigint }  (read-only; tests pass an offline fixture)
 */
export function createHoldersModule(ctx) {
  const { api, now, log, hcfg, dataDir = DEFAULT_HDATA, chain, questsStore = null } = ctx;
  const store = openHolderStore(dataDir);
  const excluded = holdersExcluded(hcfg);
  const DAY = 86_400_000;
  const userOf = (s, id) => (s.users[String(id)] ||= { userId: Number(id), status: 'none', invites: [] });

  /** One wallet ↔ one Telegram user, across this module AND the quests links. */
  function walletTakenByOther(s, wallet, key) {
    if (Object.entries(s.users).some(([k, u]) => k !== key && u.wallet && lc(u.wallet.address) === lc(wallet))) return true;
    const q = questsStore ? questsStore.participants().users : {};
    return Object.entries(q).some(([k, u]) => k !== key && u.wallet && lc(u.wallet.address) === lc(wallet));
  }
  /** The quests wallet of this user, if it was proven with a signature. */
  function questsWallet(key) {
    const u = questsStore ? questsStore.participants().users[key] : null;
    return u?.wallet?.proof === 'signature' ? u.wallet.address : null;
  }

  async function grant(msg, s, u, key) {
    const t = now(); const wallet = u.wallet.address;
    if (!hcfg.chatReady) return 'The holders chat is not open yet. Your wallet is saved: send /holder again once it opens.';
    if (excluded.has(lc(wallet))) return 'That wallet cannot qualify (burn, pool, treasury or team address).';
    let bal;
    try { bal = BigInt(await chain.balanceOf(wallet)); } catch (e) { log(`holders balance read failed: ${String(e.message).slice(0, 120)}`); return 'I could not read Robinhood Chain right now. Please try again in a few minutes.'; }
    u.lastBalance = bal.toString(); u.lastCheckedAt = isoAt(t);
    if (bal < hcfg.minWei) {
      store.save(s);
      return `Your wallet <code>${esc(shortAddr(wallet))}</code> holds <b>${esc(fmtTokens(bal))}</b> $LEEWAY right now. The holders chat needs at least <b>${esc(fmtTokens(hcfg.minWei))}</b>. Send /holder again when it does; there is nothing else to do.`;
    }
    let m = null;
    try { m = await api('getChatMember', { chat_id: hcfg.chatId, user_id: msg.from.id }); } catch { /* not a member yet, or the bot cannot see: carry on */ }
    if (isMemberStatus(m)) {
      if (u.status !== 'member') { u.status = 'member'; delete u.belowSince; }
      store.save(s);
      return 'You are already in the holders chat.';
    }
    const active = (u.invites || []).find((i) => !i.usedAt && !i.revoked && Date.parse(i.expiresAt) > t);
    if (active) {
      store.save(s);
      return `Your invite link is still valid until ${esc(active.expiresAt.slice(11, 16))} UTC and works once:\n${esc(active.link)}`;
    }
    const today = (u.invites || []).filter((i) => t - Date.parse(i.issuedAt) < DAY).length;
    if (today >= hcfg.maxInvitesPerDay) { store.save(s); return `You already received ${hcfg.maxInvitesPerDay} invite links in the last 24 hours. Please try again later.`; }
    const expire = Math.floor(t / 1000) + hcfg.inviteTtlSeconds;
    let link;
    try {
      const r = await api('createChatInviteLink', { chat_id: hcfg.chatId, name: `holder-${walletCode()}`, expire_date: expire, member_limit: 1 });
      link = r?.invite_link;
      if (!link) throw new Error('no invite_link in the reply');
    } catch (e) { log(`createChatInviteLink failed: ${String(e.message).slice(0, 120)}`); store.save(s); return 'I could not create an invite link right now. Please try again later.'; }
    // Expired-but-unused links are revoked as well, so at most one link per user can ever be live.
    for (const i of u.invites || []) {
      if (!i.usedAt && !i.revoked) { i.revoked = true; api('revokeChatInviteLink', { chat_id: hcfg.chatId, invite_link: i.link }).catch(() => {}); }
    }
    const inv = { link, linkHash: linkHash(link), issuedAt: isoAt(t), expiresAt: isoAt(expire * 1000) };
    u.invites = [...(u.invites || []).slice(-9), inv];
    if (u.status !== 'member') u.status = 'invited';
    delete u.belowSince;
    store.save(s);
    store.event({ at: inv.issuedAt, type: 'holder-invite', userId: msg.from.id, wallet, balance: bal.toString() });
    return [
      `<b>Welcome, holder.</b> <code>${esc(shortAddr(wallet))}</code> holds ${esc(fmtTokens(bal))} $LEEWAY.`,
      `Your personal invite link (works once, expires in ${Math.round(hcfg.inviteTtlSeconds / 60)} minutes):`,
      esc(link),
      '',
      `Do not share it: a join by anyone else is removed. Balances are rechecked; below ${esc(fmtTokens(hcfg.minWei))} $LEEWAY for more than ${esc(hcfg.graceHours)} hours means removal (not a ban).`,
    ].join('\n');
  }

  async function cmdHolder(msg, arg) {
    const t = now(); const key = String(msg.from.id);
    const s = store.load(); const u = userOf(s, msg.from.id);
    const [rawWallet, sig] = (arg || '').split(/\s+/).filter(Boolean);
    if (!rawWallet) {
      if (u.wallet) return grant(msg, s, u, key);
      const qw = questsWallet(key);
      if (qw) {
        if (excluded.has(lc(qw))) return 'Your linked wallet cannot qualify (burn, pool, treasury or team address).';
        if (walletTakenByOther(s, qw, key)) return 'That wallet is already used by another Telegram account. One wallet per person.';
        u.wallet = { address: qw, proof: 'quests-signature', verifiedAt: isoAt(t) };
        store.save(s);
        store.event({ at: isoAt(t), type: 'holder-wallet', userId: msg.from.id, wallet: qw, proof: 'quests-signature' });
        return grant(msg, s, u, key);
      }
      return [
        '<b>Leeway holders chat</b>',
        `A private chat for wallets holding at least ${esc(fmtTokens(hcfg.minWei))} $LEEWAY. Send <code>/holder 0xYourWallet</code> to start: you sign a short message to prove the wallet is yours, then the bot checks its balance on Robinhood Chain and sends you a single-use invite.`,
        '',
        esc(SIGNATURE_NOTICE),
      ].join('\n');
    }
    const chk = checkWallet(rawWallet, { token: hcfg.token }, excluded);
    if (chk.error === 'invalid') return 'That is not a valid EVM address. Send <code>/holder 0x…</code> with your 42-character wallet address.';
    if (chk.error) return 'That address cannot qualify (zero, token, burn, pool, treasury or team address). Send your own wallet.';
    const { wallet } = chk;
    if (walletTakenByOther(s, wallet, key)) return 'That wallet is already used by another Telegram account. One wallet per person.';
    if (u.wallet && lc(u.wallet.address) === lc(wallet)) return grant(msg, s, u, key);
    const pend = u.pending;
    const fresh = pend && lc(pend.address) === lc(wallet) && t - Date.parse(pend.issuedAt) < hcfg.codeTtlHours * 3_600_000;
    if (!sig) {
      if (!fresh) { u.pending = { address: wallet, code: walletCode(), issuedAt: isoAt(t) }; store.save(s); }
      return [
        '<b>Prove you own this wallet</b>',
        '1. Sign this exact message with that wallet ("Sign message" / personal_sign in MetaMask, Rabby, Rainbow…):',
        `<code>${esc(holderMessage(wallet, u.pending.code, msg.from.id))}</code>`,
        `2. Send <code>/holder ${esc(wallet)} 0xYourSignature</code>`,
        '',
        esc(SIGNATURE_NOTICE),
        `Regular wallets only. The code expires in ${esc(hcfg.codeTtlHours)} hours and works once.`,
      ].join('\n');
    }
    if (!/^0x[0-9a-fA-F]{130}$/.test(sig)) return 'That signature does not look right (expected 0x followed by 130 hex characters).';
    if (!fresh) return `Send <code>/holder ${esc(wallet)}</code> first to get the message to sign (codes expire).`;
    let ok = false;
    try { ok = await verifyMessage({ address: wallet, message: holderMessage(wallet, pend.code, msg.from.id), signature: sig }); } catch { ok = false; }
    if (!ok) return 'The signature does not match this wallet and message. Sign the exact message I sent (with your code and Telegram id) using the same wallet.';
    const prev = u.wallet?.address || null;
    u.wallet = { address: wallet, proof: 'signature', verifiedAt: isoAt(t) };
    delete u.pending;
    if (prev && ACTIVE.has(u.status)) delete u.belowSince; // the next recheck reads the new wallet
    store.save(s);
    store.event({ at: isoAt(t), type: prev ? 'holder-wallet-change' : 'holder-wallet', userId: msg.from.id, wallet, proof: 'signature', ...(prev && { from: prev }) });
    return grant(msg, s, u, key);
  }

  /** chat_member update in the holders chat: bind each join to the user the link was made for. */
  async function onChatMember(cm) {
    if (!hcfg.chatReady || String(cm?.chat?.id) !== String(hcfg.chatId)) return;
    const joined = isMemberStatus(cm.new_chat_member) && !isMemberStatus(cm.old_chat_member);
    const left = !isMemberStatus(cm.new_chat_member) && isMemberStatus(cm.old_chat_member);
    const who = cm.new_chat_member?.user?.id;
    if (!who) return;
    const t = now(); const at = isoAt(t);
    const s = store.load();
    if (left) {
      const u = s.users[String(who)];
      if (u && ACTIVE.has(u.status)) { u.status = 'left'; delete u.belowSince; store.save(s); store.event({ at, type: 'holder-left', userId: who }); }
      return;
    }
    if (!joined || !cm.invite_link?.invite_link) return; // added by an admin, or not one of our links: the owner's business
    const h = linkHash(cm.invite_link.invite_link);
    const owner = Object.entries(s.users).find(([, u]) => (u.invites || []).some((i) => i.linkHash === h));
    if (!owner) return;
    const [ownerKey, ou] = owner;
    const inv = ou.invites.find((i) => i.linkHash === h);
    if (String(who) === ownerKey) {
      inv.usedAt = at; ou.status = 'member';
      store.save(s);
      store.event({ at, type: 'holder-join', userId: who });
      return;
    }
    // Someone else used a link made for another user: undo the join and kill the link.
    inv.revoked = true; store.save(s);
    try { await kickWithoutBan(api, hcfg.chatId, who); } catch (e) { log(`holders: could not remove a foreign join: ${String(e.message).slice(0, 120)}`); }
    api('revokeChatInviteLink', { chat_id: hcfg.chatId, invite_link: cm.invite_link.invite_link }).catch(() => {});
    store.event({ at, type: 'holder-join-foreign', userId: who, linkOwner: Number(ownerKey) });
  }

  function cmdHolders() {
    const c = counts(store.load().users);
    return [
      '<b>Holders chat</b> (counts only)',
      `Wallets proven: ${c.proven}`,
      `Members: <b>${c.member}</b> · invited (not joined yet): ${c.invited} · in grace period: ${c.inGrace}`,
      `Left: ${c.left} · removed below minimum: ${c.removed}`,
      `Minimum: ${esc(fmtTokens(hcfg.minWei))} $LEEWAY · grace ${esc(hcfg.graceHours)} h · chat ${hcfg.chatReady ? 'set' : 'NOT set'}`,
      'Recheck: <code>node holders/holders.mjs recheck</code>',
    ].join('\n');
  }

  return {
    name: 'holders', help: ['/holder'], commands: { '/holder': cmdHolder }, ownerCommands: { '/holders': cmdHolders },
    onChatMember, updateTypes: ['chat_member'], store,
  };
}
