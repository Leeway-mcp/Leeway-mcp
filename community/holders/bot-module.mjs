// Holder-gated chat module for the community bot (contest/bot.mjs loads it). Commands:
//   /holder                      use your proven wallet (here or from the quests /link signature) to get an invite
//   /holder 0xWallet             get a one-time message to sign with that wallet
//   /holder 0xWallet 0xSig       prove the wallet; if it holds at least minHoldTokens $LEEWAY now, get a personal,
//                                short-lived invite link (join request) to the private holders chat, in this chat only
//   owner: /holders              counts only (never names or ids)
// chat_join_request: approved ONLY for the user the link was made for, with an unexpired link, whose wallet still
//                    qualifies; everyone else is declined (and a leaked link is revoked).
// chat_member: anyone who joins without an approval by this bot is removed, unless an admin added them.
// The module refuses to invite or approve while the chat lets members add people (getChat permissions).
// Private data (Telegram ids, wallets, invite links) lives in holders/data/ (gitignored) and is never published.
import { verifyMessage } from 'viem';
import { checkWallet, escapeHtml as esc, shortAddr } from '../contest/lib.mjs';
import { walletCode, SIGNATURE_NOTICE } from '../quests/bot-module.mjs';
import {
  ACTIVE, DEFAULT_HCONFIG, DEFAULT_HDATA, checkChatSafe, counts, fmtTokens, holdersExcluded, isAdminStatus, isMemberStatus, kickWithoutBan, linkHash,
  loadHoldersConfig, makeBalanceReader, openHolderStore, readHold, revokeInvites,
} from './lib.mjs';

const lc = (s) => String(s).toLowerCase();
const isoAt = (ms) => new Date(ms).toISOString();
/**
 * The exact message the user signs (EIP-191). Its prefix differs from the quests message, so a signature made for one
 * can never be replayed for the other; it binds the wallet, a one-time code and the Telegram user id.
 */
export const holderMessage = (wallet, code, telegramId) => `Leeway holders chat: I own ${wallet} · code ${code} · telegram ${telegramId}`;
export const SAFETY_TTL_MS = 10 * 60_000;

export function holdersOptionsFromEnv(env = process.env) {
  const hcfg = loadHoldersConfig(env.HOLDERS_CONFIG || DEFAULT_HCONFIG, env);
  return { hcfg, dataDir: env.HOLDERS_DATA_DIR || DEFAULT_HDATA, chain: makeBalanceReader({ rpcUrl: env.HOLDERS_RPC || hcfg.rpc, token: hcfg.token, chainId: hcfg.chainId }) };
}

/**
 * @param {object} ctx from bot.mjs ({ api, reply, now, log, isOwner, questsStore? }) plus { hcfg, dataDir, chain }
 *   chain: { balanceOf(address), minBalanceSince?(address, fromBlock) }  (read-only; tests pass an offline fixture)
 */
export function createHoldersModule(ctx) {
  const { api, now, log, hcfg, dataDir = DEFAULT_HDATA, chain, questsStore = null } = ctx;
  const store = openHolderStore(dataDir);
  const excluded = holdersExcluded(hcfg);
  const DAY = 86_400_000;
  const userOf = (s, id) => (s.users[String(id)] ||= { userId: Number(id), status: 'none', invites: [] });
  const safety = { at: 0, ok: false, why: 'not checked yet' };

  /** getChat permissions: refuse to gate a chat whose members can add people. Cached for 10 minutes. */
  async function chatSafe(force = false) {
    if (!force && safety.at && now() - safety.at < SAFETY_TTL_MS) return safety;
    const r = await checkChatSafe(api, hcfg.chatId);
    Object.assign(safety, { at: now(), ok: r.ok, why: r.why || null });
    if (!r.ok) log(`holders chat NOT safe, invites and approvals are off: ${r.why}`);
    return safety;
  }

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

  async function grant(msg, s, u) {
    const t = now(); const wallet = u.wallet.address;
    if (!hcfg.chatReady) return 'The holders chat is not open yet. Your wallet is saved: send /holder again once it opens.';
    if (!(await chatSafe()).ok) return 'The holders chat is closed to new members right now (its settings are being fixed). Your wallet is saved: please try again later.';
    if (excluded.has(lc(wallet))) return 'That wallet cannot qualify (burn, pool, treasury or team address).';
    let hold;
    try { hold = await readHold(chain, wallet, null); } catch (e) { log(`holders balance read failed: ${String(e.message).slice(0, 120)}`); return 'I could not read Robinhood Chain right now. Please try again in a few minutes.'; }
    const bal = hold.balance;
    u.lastBalance = bal.toString(); u.lastCheckedAt = isoAt(t);
    if (bal < hcfg.minWei) {
      store.save(s);
      return `Your wallet <code>${esc(shortAddr(wallet))}</code> holds <b>${esc(fmtTokens(bal))}</b> $LEEWAY right now. The holders chat needs at least <b>${esc(fmtTokens(hcfg.minWei))}</b>. Send /holder again when it does; there is nothing else to do.`;
    }
    // Note: the grace timer (belowSince) is never touched here; only the recheck clears it after a passing check.
    let m = null;
    try { m = await api('getChatMember', { chat_id: hcfg.chatId, user_id: msg.from.id }); } catch { /* not a member yet, or the bot cannot see: carry on */ }
    if (isMemberStatus(m)) {
      if (u.status !== 'member') u.status = 'member';
      store.save(s);
      return 'You are already in the holders chat.';
    }
    const active = (u.invites || []).find((i) => !i.usedAt && !i.revoked && Date.parse(i.expiresAt) > t);
    if (active) {
      store.save(s);
      return `Your invite link is still valid until ${esc(active.expiresAt.slice(11, 16))} UTC:\n${esc(active.link)}`;
    }
    const today = (u.invites || []).filter((i) => t - Date.parse(i.issuedAt) < DAY).length;
    if (today >= hcfg.maxInvitesPerDay) { store.save(s); return `You already received ${hcfg.maxInvitesPerDay} invite links in the last 24 hours. Please try again later.`; }
    const expire = Math.floor(t / 1000) + hcfg.inviteTtlSeconds;
    let link;
    try {
      // creates_join_request: the link only lets the user ASK to join; the bot approves the intended user alone.
      const r = await api('createChatInviteLink', { chat_id: hcfg.chatId, name: `holder-${walletCode()}`, expire_date: expire, creates_join_request: true });
      link = r?.invite_link;
      if (!link) throw new Error('no invite_link in the reply');
    } catch (e) { log(`createChatInviteLink failed: ${String(e.message).slice(0, 120)}`); store.save(s); return 'I could not create an invite link right now. Please try again later.'; }
    await revokeInvites(api, hcfg.chatId, u); // at most one live link per user
    const inv = { link, linkHash: linkHash(link), issuedAt: isoAt(t), expiresAt: isoAt(expire * 1000) };
    u.invites = [...(u.invites || []).slice(-9), inv];
    if (u.status !== 'member') u.status = 'invited';
    if (Number.isInteger(hold.head)) u.checkedBlock = hold.head; // continuous holding is measured from here
    store.save(s);
    store.event({ at: inv.issuedAt, type: 'holder-invite', userId: msg.from.id, wallet, balance: bal.toString() });
    return [
      `<b>Welcome, holder.</b> <code>${esc(shortAddr(wallet))}</code> holds ${esc(fmtTokens(bal))} $LEEWAY.`,
      `Your personal invite link (expires in ${Math.round(hcfg.inviteTtlSeconds / 60)} minutes). Open it and tap "Request to join": I approve your account only, after checking the balance again.`,
      esc(link),
      '',
      `Keep at least ${esc(fmtTokens(hcfg.minWei))} $LEEWAY in this wallet the whole time: balances are rechecked, and a wallet that was below the minimum at any point for more than ${esc(hcfg.graceHours)} hours is removed (not banned).`,
    ].join('\n');
  }

  async function cmdHolder(msg, arg) {
    return store.lock(async () => {
      const t = now(); const key = String(msg.from.id);
      const s = store.load(); const u = userOf(s, msg.from.id);
      const [rawWallet, sig] = (arg || '').split(/\s+/).filter(Boolean);
      if (!rawWallet) {
        if (u.wallet) return grant(msg, s, u);
        const qw = questsWallet(key);
        if (qw) {
          if (excluded.has(lc(qw))) return 'Your linked wallet cannot qualify (burn, pool, treasury or team address).';
          if (walletTakenByOther(s, qw, key)) return 'That wallet is already used by another Telegram account. One wallet per person.';
          u.wallet = { address: qw, proof: 'quests-signature', verifiedAt: isoAt(t) };
          store.save(s);
          store.event({ at: isoAt(t), type: 'holder-wallet', userId: msg.from.id, wallet: qw, proof: 'quests-signature' });
          return grant(msg, s, u);
        }
        return [
          '<b>Leeway holders chat</b>',
          `A private chat for wallets holding at least ${esc(fmtTokens(hcfg.minWei))} $LEEWAY. Send <code>/holder 0xYourWallet</code> to start: you sign a short message to prove the wallet is yours, then the bot checks its balance on Robinhood Chain and sends you a personal invite.`,
          '',
          esc(SIGNATURE_NOTICE),
        ].join('\n');
      }
      const chk = checkWallet(rawWallet, { token: hcfg.token }, excluded);
      if (chk.error === 'invalid') return 'That is not a valid EVM address. Send <code>/holder 0x…</code> with your 42-character wallet address.';
      if (chk.error) return 'That address cannot qualify (zero, token, burn, pool, treasury or team address). Send your own wallet.';
      const { wallet } = chk;
      if (walletTakenByOther(s, wallet, key)) return 'That wallet is already used by another Telegram account. One wallet per person.';
      if (u.wallet && lc(u.wallet.address) === lc(wallet)) return grant(msg, s, u);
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
      // A wallet change never resets the grace timer or the continuity window: the next recheck requires the NEW wallet
      // to have held the minimum since the previous check.
      store.save(s);
      store.event({ at: isoAt(t), type: prev ? 'holder-wallet-change' : 'holder-wallet', userId: msg.from.id, wallet, proof: 'signature', ...(prev && { from: prev }) });
      return grant(msg, s, u);
    });
  }

  /** chat_join_request: approve only the intended user, with their own live link, whose wallet still qualifies. */
  async function onJoinRequest(req) {
    if (!hcfg.chatReady || String(req?.chat?.id) !== String(hcfg.chatId)) return;
    const who = req.from?.id; if (!who) return;
    await store.lock(async () => {
      const t = now(); const at = isoAt(t);
      const s = store.load(); const u = s.users[String(who)];
      const link = req.invite_link?.invite_link || null; const h = link ? linkHash(link) : null;
      const decline = async (reason) => {
        await api('declineChatJoinRequest', { chat_id: hcfg.chatId, user_id: who }).catch((e) => log(`declineChatJoinRequest failed: ${String(e.message).slice(0, 120)}`));
        // a link used by someone else has leaked: kill it
        if (h) {
          for (const [k, x] of Object.entries(s.users)) {
            const inv = k !== String(who) && (x.invites || []).find((i) => i.linkHash === h && !i.revoked);
            if (inv) { inv.revoked = true; await api('revokeChatInviteLink', { chat_id: hcfg.chatId, invite_link: inv.link }).catch(() => {}); }
          }
        }
        store.save(s);
        store.event({ at, type: 'holder-decline', userId: who, reason });
      };
      const inv = u && h ? (u.invites || []).find((i) => i.linkHash === h) : null;
      if (!inv) return decline(u ? 'not-their-link' : 'unknown-user');
      if (inv.usedAt || inv.revoked || Date.parse(inv.expiresAt) <= t) return decline('link-used-or-expired');
      if (!(await chatSafe()).ok) return decline('chat-unsafe');
      if (!u.wallet || excluded.has(lc(u.wallet.address))) return decline('excluded');
      let hold;
      try { hold = await readHold(chain, u.wallet.address, null); } catch (e) { log(`holders balance read failed: ${String(e.message).slice(0, 120)}`); return decline('chain-unavailable'); }
      if (hold.balance < hcfg.minWei) return decline('below-minimum');
      inv.usedAt = at; u.status = 'member'; u.approvedAt = at;
      if (Number.isInteger(hold.head)) u.checkedBlock = hold.head;
      store.save(s);
      try { await api('approveChatJoinRequest', { chat_id: hcfg.chatId, user_id: who }); } catch (e) {
        log(`approveChatJoinRequest failed: ${String(e.message).slice(0, 120)}`);
        const s2 = store.load(); const u2 = s2.users[String(who)]; u2.status = 'invited'; delete u2.approvedAt; store.save(s2);
        return;
      }
      store.event({ at, type: 'holder-approve', userId: who, balance: hold.balance.toString() });
    });
  }

  /** chat_member: joins that this bot did not approve are undone unless an admin added the person. */
  async function onChatMember(cm) {
    if (!hcfg.chatReady || String(cm?.chat?.id) !== String(hcfg.chatId)) return;
    const joined = isMemberStatus(cm.new_chat_member) && !isMemberStatus(cm.old_chat_member);
    const left = !isMemberStatus(cm.new_chat_member) && isMemberStatus(cm.old_chat_member);
    const who = cm.new_chat_member?.user?.id;
    if (!who) return;
    await store.lock(async () => {
      const at = isoAt(now());
      const s = store.load(); const u = s.users[String(who)];
      if (left) {
        if (u && ACTIVE.has(u.status)) { await revokeInvites(api, hcfg.chatId, u); u.status = 'left'; delete u.belowSince; store.save(s); store.event({ at, type: 'holder-left', userId: who }); }
        return;
      }
      if (!joined) return;
      if (u && u.status === 'member' && u.approvedAt) { store.event({ at, type: 'holder-join', userId: who }); return; }
      const actor = cm.from?.id;
      if (actor && actor !== who) {
        let am = null;
        try { am = await api('getChatMember', { chat_id: hcfg.chatId, user_id: actor }); } catch { /* treat as not an admin */ }
        if (isAdminStatus(am)) { store.event({ at, type: 'holder-join-by-admin', userId: who }); return; } // the owner's decision
      }
      try { await kickWithoutBan(api, hcfg.chatId, who); } catch (e) { log(`holders: could not remove an unapproved join: ${String(e.message).slice(0, 120)}`); }
      store.event({ at, type: 'holder-join-unapproved', userId: who, ...(actor && actor !== who && { addedBy: actor }) });
    });
  }

  function cmdHolders() {
    const c = counts(store.load().users);
    return [
      '<b>Holders chat</b> (counts only)',
      `Wallets proven: ${c.proven}`,
      `Members: <b>${c.member}</b> · invited (not joined yet): ${c.invited} · in grace period: ${c.inGrace}`,
      `Left: ${c.left} · removed below minimum: ${c.removed}`,
      `Minimum: ${esc(fmtTokens(hcfg.minWei))} $LEEWAY · grace ${esc(hcfg.graceHours)} h · chat ${hcfg.chatReady ? 'set' : 'NOT set'} · safety ${safety.at ? (safety.ok ? 'ok' : `NOT ok: ${esc(safety.why)}`) : 'not checked yet'}`,
      'Recheck: <code>node holders/holders.mjs recheck</code>',
    ].join('\n');
  }

  /** Called by bot.start(): check the chat settings once at startup (logged loudly when unsafe). */
  async function start() { if (hcfg.chatReady) await chatSafe(true); }

  return {
    name: 'holders', help: ['/holder'], commands: { '/holder': cmdHolder }, ownerCommands: { '/holders': cmdHolders },
    onChatMember, onJoinRequest, start, updateTypes: ['chat_member', 'chat_join_request'], store,
  };
}
