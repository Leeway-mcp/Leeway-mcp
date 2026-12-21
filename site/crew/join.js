// Leeway Crew Pass: link a wallet (leeway.icu/crew/join.html?c=CODE, the one-time link from @LeewayProBot).
// Talks only to the browser wallet (EIP-6963 discovery, window.ethereum as a fallback) and to /api/crew on this site.
// The only wallet requests are eth_requestAccounts and personal_sign of the sign-in message: never a transaction,
// never an approval. No external scripts; every text from the server or a wallet is set with textContent.
// Before any wallet is touched, the page checks the join code (GET /api/crew/status) and shows the Telegram account the
// wallet would be linked to, so a forwarded link is visible as someone else's.
// The page speaks English, Simplified Chinese or Korean (site/crew/i18n.js pickLang: Telegram's language_code, ?lang=,
// the browser): the texts below, by key, and the page's own elements marked data-i18n. The message the wallet signs is
// never translated (the server compares it byte for byte): on zh and ko a translated note explains it instead.
// ?lang= stays in the address bar and in the copied link; it is never sent to the API.
import { ANTI_PHISHING, applyLang, fill, pickLang } from './i18n.js';

/** Texts this script writes, per language. A zh/ko text that is missing falls back to English (a test checks there is none). */
export const JOIN_TEXT = {
  en: {
    net: 'Could not reach leeway.icu. Check your connection and try again.',
    http: 'The server answered {status}. Please try again in a minute.',
    'cancelled.t': 'Cancelled in your wallet.', 'cancelled.x': 'Nothing was signed. You can try again.',
    'pending.t': 'Your wallet already has a request open.', 'pending.x': 'Open the wallet window and answer it, or close it and try again.',
    'next.newLink': 'Send /crew to {bot} for a new link.', 'next.reload': 'Reload this page to get a new sign-in message.', 'next.wait': 'Wait a minute, then try again.',
    notLinked: 'Not linked.', 'wrong.t': 'Something went wrong.', 'wrong.next': 'Reload this page and try again.',
    'walletHint.pick': 'Pick the wallet that holds your $LEEWAY (on Robinhood Chain).', 'walletHint.looking': 'Looking for wallets in this browser…',
    'err.noAccount': 'The wallet did not share an account.', 'err.unexpected': 'Unexpected sign-in message.', 'err.noSig': 'The wallet sent no signature.',
    'checking.t': 'Checking…', 'checking.x': 'Verifying the signature and your holding on Robinhood Chain.',
    'linked.already': 'Wallet already linked.', 'linked.new': 'Wallet linked.',
    'move.t': 'Wallet linked, waiting for its notice period.',
    'move.x': '{wallet} already backs another member\'s Crew Pass. It moves to your account on {when} unless that member keeps it, and it does not count for your pass until then.',
    'move.next': '{bot} tells you when it moves. You can close this page.',
    'active.t': "You're crew.", 'active.x': '{wallet} is linked and your pass is active: crew perks are on. {bot} confirmed it in Telegram too.',
    'active.next': 'In the bot: /watch 0x… adds wallets to Wallet Watch, /status shows your pass.',
    'grace.x': '{wallet} is linked. Your pass is in its grace period until {when}.', 'grace.next': '/status in {bot} has the details.',
    'chain.x': '{wallet} is linked. Robinhood Chain could not be read just now, so your holding is not checked yet.',
    'chain.next': '{bot} checks it again within the hour and tells you; /status in {bot} shows it too.',
    'countdown.x': '{wallet} is linked. Your pass becomes active in about {duration} if your linked wallets keep holding at least {threshold} $LEEWAY together.',
    'countdown.next': 'Nothing else to do: you can close this page. {bot} tells you when you are crew.',
    'hold.x': '{wallet} is linked. To become crew, your linked wallets need at least {threshold} $LEEWAY together for {hours} hours in a row.',
    'hold.next': 'Link more wallets with /crew in {bot}; their balances add up.',
    expired: 'This link has probably expired (links work for 10 minutes). If signing fails, send /crew to {bot} for a new one.',
    left: 'This link works for about {duration} more.',
    'invalid.x': 'This join link is not valid any more (used, replaced by a newer one, or expired).',
    'used.x': 'This join link was already used.', 'used.next': 'Send /crew to {bot} for a new link, or /status to see your pass.',
    'account.byId': 'with the id {id}', 'account.asker': 'that asked the bot for this link',
    'account.noUser': 'This account has no @username{firstName}. Send /myid to {bot}: the id it shows must be {id}. If it is not, do not sign.',
    'account.firstName': ' (its first name reads "{name}", which anyone can pick)', 'account.theOne': 'the one above',
    'copy.done': 'Copied. Paste it into your wallet app\'s browser.', 'copy.below': 'Copy the link below',
    'nolink.t': 'This page needs your join link.', 'nolink.x': 'Open it from the one-time link {bot} sends you after /crew. Links work once, for 10 minutes.',
    'nowallet.t': 'No browser wallet found.',
    'nowallet.x': 'Install a wallet extension (for example MetaMask, Rabby or Coinbase Wallet), or open your join link in your wallet app\'s built-in browser: tap "Copy join link" above and paste it there.',
    browserWallet: 'Browser wallet', 'dur.hm': '{h} h {m} min', 'dur.m': '{m} min',
  },
  zh: {
    net: '无法连接 leeway.icu。请检查网络后重试。',
    http: '服务器返回了 {status}。请一分钟后再试。',
    'cancelled.t': '已在钱包中取消。', 'cancelled.x': '没有签署任何内容。你可以再试一次。',
    'pending.t': '你的钱包里已经有一个待处理的请求。', 'pending.x': '打开钱包窗口处理它，或者关闭后重试。',
    'next.newLink': '向 {bot} 发送 /crew 获取新链接。', 'next.reload': '重新加载本页面，获取新的登录消息。', 'next.wait': '请等一分钟再试。',
    notLinked: '未绑定。', 'wrong.t': '出了点问题。', 'wrong.next': '请重新加载本页面再试。',
    'walletHint.pick': '选择持有你的 $LEEWAY 的钱包（在 Robinhood Chain 上）。', 'walletHint.looking': '正在查找此浏览器中的钱包…',
    'err.noAccount': '钱包没有提供账户。', 'err.unexpected': '登录消息格式异常。', 'err.noSig': '钱包没有返回签名。',
    'checking.t': '正在检查…', 'checking.x': '正在验证签名，并在 Robinhood Chain 上读取你的持有量。',
    'linked.already': '这个钱包之前已绑定。', 'linked.new': '钱包已绑定。',
    'move.t': '钱包已绑定，正在等待通知期结束。',
    'move.x': '{wallet} 已经在支持另一位成员的 Crew Pass。除非那位成员保留它，它会在 {when} 转移到你的账号；在此之前它不计入你的 Pass。',
    'move.next': '转移时 {bot} 会通知你。你可以关闭本页面。',
    'active.t': '你已成为船员。', 'active.x': '{wallet} 已绑定，你的 Pass 已生效：船员权益已开启。{bot} 也在 Telegram 中确认了。',
    'active.next': '在机器人中：/watch 0x… 把钱包加入 Wallet Watch，/status 查看你的 Pass。',
    'grace.x': '{wallet} 已绑定。你的 Pass 处于宽限期，直到 {when}。', 'grace.next': '在 {bot} 中发送 /status 查看详情。',
    'chain.x': '{wallet} 已绑定。刚才无法读取 Robinhood Chain，所以还没有检查你的持有量。',
    'chain.next': '{bot} 会在一小时内重新检查并通知你；在 {bot} 中发送 /status 也能看到。',
    'countdown.x': '{wallet} 已绑定。只要你绑定的钱包合计持续持有至少 {threshold} $LEEWAY，你的 Pass 大约在 {duration}后生效。',
    'countdown.next': '无需其他操作：你可以关闭本页面。你成为船员时 {bot} 会通知你。',
    'hold.x': '{wallet} 已绑定。要成为船员，你绑定的钱包需要连续 {hours} 小时合计持有至少 {threshold} $LEEWAY。',
    'hold.next': '在 {bot} 中用 /crew 绑定更多钱包；余额会合并计算。',
    expired: '这个链接可能已过期（链接 10 分钟内有效）。如果签名失败，请向 {bot} 发送 /crew 获取新链接。',
    left: '这个链接大约还能用 {duration}。',
    'invalid.x': '这个加入链接已失效（已使用、被更新的链接取代，或已过期）。',
    'used.x': '这个加入链接已经用过了。', 'used.next': '向 {bot} 发送 /crew 获取新链接，或发送 /status 查看你的 Pass。',
    'account.byId': 'ID 为 {id} 的账号', 'account.asker': '向机器人索取此链接的账号',
    'account.noUser': '这个账号没有 @用户名{firstName}。向 {bot} 发送 /myid：它显示的 ID 必须是 {id}。如果不是，请不要签名。',
    'account.firstName': '（它的名字显示为"{name}"，任何人都可以取这个名字）', 'account.theOne': '上面那个',
    'copy.done': '已复制。粘贴到钱包 App 的浏览器里。', 'copy.below': '复制下面的链接',
    'nolink.t': '本页面需要你的加入链接。', 'nolink.x': '请从 {bot} 在你发送 /crew 后发来的一次性链接打开。链接只能用一次，10 分钟内有效。',
    'nowallet.t': '没有找到浏览器钱包。',
    'nowallet.x': '请安装钱包扩展（例如 MetaMask、Rabby 或 Coinbase Wallet），或者在钱包 App 的内置浏览器中打开你的加入链接：点上面的"复制加入链接"，然后粘贴到那里。',
    browserWallet: '浏览器钱包', 'dur.hm': '{h} 小时 {m} 分钟', 'dur.m': '{m} 分钟',
  },
  ko: {
    net: 'leeway.icu에 연결할 수 없습니다. 연결을 확인하고 다시 시도하세요.',
    http: '서버가 {status} 응답을 보냈습니다. 1분 뒤 다시 시도하세요.',
    'cancelled.t': '지갑에서 취소했습니다.', 'cancelled.x': '아무것도 서명되지 않았습니다. 다시 시도할 수 있습니다.',
    'pending.t': '지갑에 이미 열려 있는 요청이 있습니다.', 'pending.x': '지갑 창을 열어 응답하거나, 닫고 다시 시도하세요.',
    'next.newLink': '{bot}에 /crew를 보내 새 링크를 받으세요.', 'next.reload': '이 페이지를 새로 고쳐 새 로그인 메시지를 받으세요.', 'next.wait': '1분 기다린 뒤 다시 시도하세요.',
    notLinked: '연결되지 않았습니다.', 'wrong.t': '문제가 발생했습니다.', 'wrong.next': '이 페이지를 새로 고친 뒤 다시 시도하세요.',
    'walletHint.pick': '$LEEWAY를 보유한 지갑을 고르세요(Robinhood Chain).', 'walletHint.looking': '이 브라우저에서 지갑을 찾는 중…',
    'err.noAccount': '지갑이 계정을 공유하지 않았습니다.', 'err.unexpected': '예상하지 못한 로그인 메시지입니다.', 'err.noSig': '지갑이 서명을 보내지 않았습니다.',
    'checking.t': '확인 중…', 'checking.x': '서명과 Robinhood Chain의 보유량을 확인하고 있습니다.',
    'linked.already': '이미 연결된 지갑입니다.', 'linked.new': '지갑이 연결되었습니다.',
    'move.t': '지갑이 연결되었고, 통지 기간을 기다리는 중입니다.',
    'move.x': '{wallet}은(는) 이미 다른 회원의 Crew Pass를 뒷받침하고 있습니다. 그 회원이 지키지 않으면 {when}에 내 계정으로 옮겨지며, 그때까지는 내 패스에 포함되지 않습니다.',
    'move.next': '옮겨지면 {bot}이 알려 드립니다. 이 페이지를 닫아도 됩니다.',
    'active.t': '크루가 되었습니다.', 'active.x': '{wallet}이(가) 연결되었고 패스가 활성화되었습니다. 크루 혜택이 켜졌습니다. {bot}도 Telegram에서 확인해 드렸습니다.',
    'active.next': '봇에서: /watch 0x…로 Wallet Watch에 지갑을 추가하고, /status로 패스를 확인하세요.',
    'grace.x': '{wallet}이(가) 연결되었습니다. 패스는 {when}까지 유예 기간입니다.', 'grace.next': '자세한 내용은 {bot}에서 /status로 확인하세요.',
    'chain.x': '{wallet}이(가) 연결되었습니다. 방금 Robinhood Chain을 읽을 수 없어 보유량은 아직 확인하지 못했습니다.',
    'chain.next': '{bot}이 1시간 안에 다시 확인하고 알려 드립니다. {bot}에서 /status로도 볼 수 있습니다.',
    'countdown.x': '{wallet}이(가) 연결되었습니다. 연결된 지갑들이 합쳐서 {threshold} $LEEWAY 이상을 계속 보유하면 약 {duration} 뒤에 패스가 활성화됩니다.',
    'countdown.next': '더 할 일은 없습니다. 이 페이지를 닫아도 됩니다. 크루가 되면 {bot}이 알려 드립니다.',
    'hold.x': '{wallet}이(가) 연결되었습니다. 크루가 되려면 연결된 지갑들이 합쳐서 {threshold} $LEEWAY 이상을 {hours}시간 연속 보유해야 합니다.',
    'hold.next': '{bot}에서 /crew로 지갑을 더 연결하세요. 잔액은 합산됩니다.',
    expired: '이 링크는 만료되었을 수 있습니다(링크는 10분 동안 유효). 서명이 실패하면 {bot}에 /crew를 보내 새 링크를 받으세요.',
    left: '이 링크는 약 {duration} 더 쓸 수 있습니다.',
    'invalid.x': '이 가입 링크는 더 이상 유효하지 않습니다(사용됨, 새 링크로 대체됨, 또는 만료됨).',
    'used.x': '이 가입 링크는 이미 사용되었습니다.', 'used.next': '{bot}에 /crew를 보내 새 링크를 받거나, /status로 패스를 확인하세요.',
    'account.byId': 'ID {id}', 'account.asker': '봇에게 이 링크를 요청한 계정',
    'account.noUser': '이 계정에는 @username이 없습니다{firstName}. {bot}에 /myid를 보내세요. 표시되는 ID가 {id}이어야 합니다. 아니라면 서명하지 마세요.',
    'account.firstName': '(이름은 "{name}"(으)로 표시되지만, 이름은 누구나 정할 수 있습니다)', 'account.theOne': '위에 표시된 ID',
    'copy.done': '복사했습니다. 지갑 앱의 브라우저에 붙여 넣으세요.', 'copy.below': '아래 링크를 복사하세요',
    'nolink.t': '이 페이지에는 가입 링크가 필요합니다.', 'nolink.x': '/crew를 보낸 뒤 {bot}이 보내 주는 일회용 링크로 여세요. 링크는 한 번만, 10분 동안 쓸 수 있습니다.',
    'nowallet.t': '브라우저 지갑을 찾지 못했습니다.',
    'nowallet.x': '지갑 확장 프로그램(예: MetaMask, Rabby, Coinbase Wallet)을 설치하거나, 지갑 앱의 내장 브라우저에서 가입 링크를 여세요. 위의 "가입 링크 복사"를 누른 뒤 거기에 붙여 넣으면 됩니다.',
    browserWallet: '브라우저 지갑', 'dur.hm': '{h}시간 {m}분', 'dur.m': '{m}분',
  },
};

/**
 * Server errors (community/crew/lib/link.mjs and server.mjs answer { error: code, message: English }), by code. A code
 * without a translation shows the server's English message. "{n}" (limit) is read from that message.
 */
export const API_TEXT = {
  zh: {
    closed: 'Crew Pass 尚未开放。',
    not_launched: 'Crew Pass 尚未上线。关注 https://t.me/leewaymcp 获取上线消息。',
    exclusions_invalid: '绑定功能正在维护，暂时暂停。请稍后再试。',
    bad_address: '这不是有效的钱包地址。',
    excluded: '这个地址不能用于支持 Crew Pass（销毁地址或流动池地址、代币本身，或在已公布的排除名单上）。',
    bad_code: '这个加入链接无效。向机器人发送 /crew 获取新链接。',
    code_unknown: '这个加入链接无效。向机器人发送 /crew 获取新链接。',
    code_replaced: '这个链接已被更新的加入链接取代。请使用机器人最新发给你的链接。',
    code_used: '这个加入链接已经用过了。向机器人发送 /crew 获取新链接。',
    code_expired: '这个加入链接已过期（链接 10 分钟内有效）。向机器人发送 /crew 获取新链接。',
    too_many_nonces: '这个加入链接的登录请求太多了。向机器人发送 /crew 获取新链接。',
    bad_message: '签名的消息缺失、格式错误，或不是 Leeway 登录消息。',
    bad_signature_format: '签名缺失或格式错误。',
    wrong_domain: '这条消息不是为 leeway.icu 生成的。不要为其他网站签名。',
    wrong_uri: '这条消息是给另一个页面的。',
    wrong_chain: '这条消息不是给 Robinhood Chain (4663) 的。',
    wrong_address: '这条消息是为另一个钱包生成的。',
    nonce_unknown: '找不到这个登录请求。请从你的加入链接重新加载页面后再试。',
    nonce_other_account: '这个登录请求属于另一个加入链接。请使用机器人发给你的链接。',
    nonce_used: '这个登录请求已经用过了。重新加载页面获取新的请求。',
    nonce_expired: '这个登录请求已过期。重新加载页面获取新的请求。',
    message_mismatch: '你签名的消息与 Leeway 发出的不一致。请按显示的内容原样签名。',
    limit: '你已经绑定了 {n} 个钱包，这是每位成员的上限。请先解绑一个。',
    chain_unavailable: '暂时无法读取 Robinhood Chain 来检查合约钱包。请几分钟后再试。',
    bad_signature: '签名与这个钱包不匹配。请用你连接的钱包签名，不要修改消息。',
    rate_limited: '请求太多。请等一分钟再试。',
    origin: '不允许来自这个来源的请求。',
    internal: '出了点问题。请再试一次。',
    too_many_codes: '过去一小时内你索取的加入链接太多了。请稍后再试。',
    move_pending: '这个钱包正在转移到另一个 Telegram 账号。请等那次转移完成或取消后再试。',
  },
  ko: {
    closed: 'Crew Pass는 아직 열리지 않았습니다.',
    not_launched: 'Crew Pass는 아직 출시되지 않았습니다. 출시 소식은 https://t.me/leewaymcp에서 확인하세요.',
    exclusions_invalid: '점검 중이라 연결이 일시 중지되었습니다. 나중에 다시 시도하세요.',
    bad_address: '올바른 지갑 주소가 아닙니다.',
    excluded: '이 주소는 Crew Pass를 뒷받침할 수 없습니다(소각 또는 풀 주소, 토큰 자체, 또는 공개된 제외 목록에 있는 주소).',
    bad_code: '유효하지 않은 가입 링크입니다. 봇에 /crew를 보내 새 링크를 받으세요.',
    code_unknown: '유효하지 않은 가입 링크입니다. 봇에 /crew를 보내 새 링크를 받으세요.',
    code_replaced: '더 새로운 가입 링크가 이 링크를 대체했습니다. 봇이 보낸 최신 링크를 사용하세요.',
    code_used: '이미 사용된 가입 링크입니다. 봇에 /crew를 보내 새 링크를 받으세요.',
    code_expired: '가입 링크가 만료되었습니다(링크는 10분 동안 유효). 봇에 /crew를 보내 새 링크를 받으세요.',
    too_many_nonces: '이 가입 링크로 로그인 요청이 너무 많았습니다. 봇에 /crew를 보내 새 링크를 받으세요.',
    bad_message: '서명된 메시지가 없거나 형식이 잘못되었거나, Leeway 로그인 메시지가 아닙니다.',
    bad_signature_format: '서명이 없거나 형식이 잘못되었습니다.',
    wrong_domain: '이 메시지는 leeway.icu용이 아닙니다. 다른 사이트의 메시지에 서명하지 마세요.',
    wrong_uri: '이 메시지는 다른 페이지용입니다.',
    wrong_chain: '이 메시지는 Robinhood Chain(4663)용이 아닙니다.',
    wrong_address: '이 메시지는 다른 지갑용입니다.',
    nonce_unknown: '알 수 없는 로그인 요청입니다. 가입 링크로 페이지를 다시 열고 시도하세요.',
    nonce_other_account: '이 로그인 요청은 다른 가입 링크의 것입니다. 봇이 보낸 링크를 사용하세요.',
    nonce_used: '이미 사용된 로그인 요청입니다. 페이지를 새로 고쳐 새 요청을 받으세요.',
    nonce_expired: '로그인 요청이 만료되었습니다. 페이지를 새로 고쳐 새 요청을 받으세요.',
    message_mismatch: '서명한 메시지가 Leeway가 보낸 메시지와 다릅니다. 표시된 그대로 서명하세요.',
    limit: '이미 지갑 {n}개를 연결했습니다. 회원 한 명이 연결할 수 있는 최대 개수입니다. 먼저 하나를 연결 해제하세요.',
    chain_unavailable: 'Robinhood Chain을 읽을 수 없어 컨트랙트 지갑을 확인하지 못했습니다. 몇 분 뒤 다시 시도하세요.',
    bad_signature: '서명이 이 지갑과 맞지 않습니다. 연결한 지갑으로, 메시지를 바꾸지 말고 서명하세요.',
    rate_limited: '요청이 너무 많습니다. 1분 기다린 뒤 다시 시도하세요.',
    origin: '이 출처의 요청은 허용되지 않습니다.',
    internal: '문제가 발생했습니다. 다시 시도하세요.',
    too_many_codes: '지난 1시간 동안 가입 링크를 너무 많이 요청했습니다. 나중에 다시 시도하세요.',
    move_pending: '이 지갑은 이미 다른 Telegram 계정으로 옮겨지는 중입니다. 그 이동이 끝나거나 취소된 뒤 다시 시도하세요.',
  },
};

/** join.html's own elements (data-i18n), zh and ko only: the English is the HTML. "{bot}" is the page's bot slot. */
export const JOIN_PAGE = {
  zh: {
    title: '绑定钱包：Leeway Crew Pass | Leeway',
    homeLabel: 'Leeway 首页',
    h1: '绑定你的钱包',
    lead: '一条免费的登录消息即可证明钱包属于你。不发交易，没有 Gas 费，钱包里的任何东西都不会转出。',
    'anti.lead': `<b>${ANTI_PHISHING.zh}</b>`,
    'anti.text': '请检查地址栏：本页面只在 <code>leeway.icu</code> 上。如果你的钱包要求的不是消息签名，而是其他任何操作，请拒绝。',
    'account.lead': '这会把钱包绑定到这个 Telegram 账号：<b id="accountLabel"></b>。',
    'account.notYours': '如果这不是你的账号，请关闭本页面，不要签名：有人把他们的加入链接转发给了你。<span id="timeLeft"></span>',
    step1: '1. 选择你的钱包',
    'walletHint.looking': '正在查找此浏览器中的钱包…',
    phone: '在手机上，请在钱包 App 的内置浏览器（MetaMask、Coinbase Wallet、Rabby…）中打开本页面：复制链接，打开钱包 App，粘贴到它的浏览器里。',
    'copy.button': '复制加入链接', 'copy.field': '你的加入链接',
    step2: '2. 签署登录消息',
    'sign.connected': '已连接：<span id="addr" class="cw-addr"></span>。你的钱包会原样显示下面这条消息。它写明了 leeway.icu 和上面的 Telegram 账号，并说明它无法转移资金。',
    'sign.note': '钱包里显示的消息是英文的，请按原样签名：服务器会逐字核对，改动任何一个字都会失败。它的意思是：用你的以太坊账户登录 leeway.icu；把这个钱包绑定到上面这个 Telegram 账号，用于 Leeway Crew Pass；这不是一笔交易，无法转移资金。其余几行是网址、链 ID（4663，Robinhood Chain）、一次性随机数 (nonce) 和有效期。',
    'sign.button': '用这个钱包登录',
    'foot.help': '有问题？向 {bot} 发送 <code>/help</code>。Pass 如何运作：<a href="../crew.html#how">Crew Pass</a>。会存储哪些数据：<a href="../privacy.html#crew">隐私政策</a>。',
    'foot.nfa': 'Leeway ©2026 · 不构成投资建议。', 'foot.home': '首页', 'foot.token': '代币用途', 'foot.privacy': '隐私政策', 'foot.feedback': '反馈', 'foot.cookies': 'Cookie 设置',
  },
  ko: {
    title: '지갑 연결: Leeway Crew Pass | Leeway',
    homeLabel: 'Leeway 홈',
    h1: '지갑 연결하기',
    lead: '무료 로그인 메시지 한 번으로 내 지갑임을 증명합니다. 트랜잭션도, 가스비도 없으며, 지갑에서 아무것도 나가지 않습니다.',
    'anti.lead': `<b>${ANTI_PHISHING.ko}</b>`,
    'anti.text': '주소창을 확인하세요. 이 페이지는 <code>leeway.icu</code>에만 있습니다. 지갑이 메시지 서명 외에 다른 것을 요청하면 거부하세요.',
    'account.lead': '이 지갑을 다음 Telegram 계정에 연결합니다: <b id="accountLabel"></b>',
    'account.notYours': '내 계정이 아니라면 이 페이지를 닫고 서명하지 마세요. 누군가 자신의 가입 링크를 전달한 것입니다. <span id="timeLeft"></span>',
    step1: '1. 지갑 선택',
    'walletHint.looking': '이 브라우저에서 지갑을 찾는 중…',
    phone: '휴대폰에서는 지갑 앱의 내장 브라우저(MetaMask, Coinbase Wallet, Rabby…)에서 이 페이지를 여세요. 링크를 복사하고, 지갑 앱을 열어 그 브라우저에 붙여 넣으면 됩니다.',
    'copy.button': '가입 링크 복사', 'copy.field': '내 가입 링크',
    step2: '2. 로그인 메시지에 서명',
    'sign.connected': '연결됨: <span id="addr" class="cw-addr"></span>. 지갑에 아래 메시지가 그대로 표시됩니다. 메시지에는 leeway.icu와 위의 Telegram 계정이 적혀 있고, 자금을 옮길 수 없다고 쓰여 있습니다.',
    'sign.note': '지갑에 표시되는 메시지는 영어입니다. 그대로 서명하세요. 서버가 한 글자씩 대조하므로 바꾸면 실패합니다. 뜻은 이렇습니다: 이더리움 계정으로 leeway.icu에 로그인하며, 이 지갑을 위의 Telegram 계정에 Leeway Crew Pass용으로 연결합니다. 트랜잭션이 아니며 자금을 옮길 수 없습니다. 나머지 줄은 주소(URI), 체인 ID(4663, Robinhood Chain), 일회용 논스(nonce)와 유효 시간입니다.',
    'sign.button': '이 지갑으로 로그인',
    'foot.help': '궁금한 점이 있나요? {bot}에 <code>/help</code>를 보내세요. 패스 작동 방식: <a href="../crew.html#how">Crew Pass</a>. 저장되는 정보: <a href="../privacy.html#crew">개인정보 처리방침</a>.',
    'foot.nfa': 'Leeway ©2026 · 투자 조언이 아닙니다.', 'foot.home': '홈', 'foot.token': '토큰의 쓰임새', 'foot.privacy': '개인정보', 'foot.feedback': '피드백', 'foot.cookies': '쿠키 설정',
  },
};

const hasDom = typeof document !== 'undefined';
const LANG = hasDom ? pickLang(globalThis) : 'en';
/** The text for key in the page language ({name} placeholders filled); English when a translation is missing. */
const tr = (key, vars) => fill(JOIN_TEXT[LANG]?.[key] ?? JOIN_TEXT.en[key] ?? key, vars);
/** A server error in a language, by its code; the server's English for a code without a translation. */
export function apiText(lang, code, message) {
  const s = API_TEXT[lang]?.[code];
  if (!s) return message;
  if (s.includes('{n}')) { const n = /(\d+) wallets/.exec(String(message || ''))?.[1]; return n ? fill(s, { n }) : message; }
  return s;
}

const $ = (id) => document.getElementById(id);
const root = hasDom ? $('main') : null;
const API = (root?.dataset.api || '/api/crew').replace(/\/+$/, '');
const CODE_RE = /^[A-Za-z0-9_-]{24}$/;
const ADDR_RE = /^0x[0-9a-fA-F]{40}$/;
const ICON_RE = /^data:image\/(png|svg\+xml|webp|jpeg|gif);base64,[A-Za-z0-9+/=]+$/;
const KEY = 'leeway-crew-code';
const BOT = ((hasDom && document.querySelector('[data-crew="bot"]')?.textContent) || '@LeewayProBot').trim();
const NEW_LINK = new Set(['bad_code', 'code_unknown', 'code_used', 'code_expired', 'code_replaced', 'too_many_nonces', 'closed']);
const AGAIN = new Set(['nonce_expired', 'nonce_used', 'nonce_unknown', 'message_mismatch', 'bad_signature', 'chain_unavailable']);

const state = { code: null, wallet: null, address: null, message: null, busy: false, expiresAt: null, clockOffset: 0 };
const JOIN_URL = 'https://leeway.icu/crew/join.html';

/** The code from ?c= (then removed from the address bar and kept for this tab only), or from this tab's storage. */
function readCode() {
  const u = new URL(location.href);
  const c = u.searchParams.get('c');
  if (c && CODE_RE.test(c)) {
    try { sessionStorage.setItem(KEY, c); } catch { /* storage blocked: the code stays in memory */ }
    u.searchParams.delete('c');
    try { history.replaceState(null, '', u.pathname + u.search + u.hash); } catch { /* ignore */ }
    return c;
  }
  let s = null;
  try { s = sessionStorage.getItem(KEY); } catch { /* ignore */ }
  return s && CODE_RE.test(s) ? s : null;
}

function show(kind, title, text = '', next = '') {
  const box = $('result');
  box.hidden = false;
  box.className = `cw-result is-${kind}`;
  $('resultTitle').textContent = title;
  $('resultText').textContent = text;
  $('resultNext').textContent = next;
  $('resultNext').hidden = !next;
}
const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const duration = (ms) => { const m = Math.max(1, Math.ceil(ms / 60000)); const h = Math.floor(m / 60); return h ? tr('dur.hm', { h, m: String(m % 60).padStart(2, '0') }) : tr('dur.m', { m }); };
const utc = (t) => `${new Date(t).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

class ApiError extends Error { constructor(status, code, message) { super(message); this.status = status; this.code = code; } }
async function api(path, body) {
  let r;
  try {
    r = body === undefined
      ? await fetch(`${API}${path}`, { method: 'GET', credentials: 'omit', cache: 'no-store' })
      : await fetch(`${API}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), credentials: 'omit', cache: 'no-store' });
  } catch { throw new ApiError(0, 'network', tr('net')); }
  let j = null;
  try { j = await r.json(); } catch { /* not JSON */ }
  if (!r.ok || !j || j.ok === false) throw new ApiError(r.status, j?.error || 'http', j?.message ? apiText(LANG, j.error, j.message) : tr('http', { status: r.status }));
  return j;
}

function fail(e) {
  state.busy = false;
  setBusy(false);
  const code = e?.code;
  if (code === 4001 || code === 'ACTION_REJECTED') return show('err', tr('cancelled.t'), tr('cancelled.x'));
  if (code === -32002) return show('err', tr('pending.t'), tr('pending.x'));
  if (e instanceof ApiError) {
    const next = NEW_LINK.has(code) ? tr('next.newLink', { bot: BOT }) : AGAIN.has(code) ? tr('next.reload') : code === 'rate_limited' ? tr('next.wait') : '';
    return show('err', tr('notLinked'), e.message, next);
  }
  return show('err', tr('wrong.t'), String(e?.message || e).slice(0, 200), tr('wrong.next'));
}
function setBusy(on) {
  for (const b of document.querySelectorAll('.cw-wallet, #signBtn')) b.disabled = on;
}

/* ---------- wallets: EIP-6963 discovery, window.ethereum fallback ---------- */
const wallets = new Map();
function addWallet(d) {
  if (!d || !d.info || !d.provider || typeof d.provider.request !== 'function') return;
  const id = String(d.info.uuid || d.info.rdns || d.info.name || wallets.size);
  if (wallets.has(id)) return;
  wallets.set(id, { name: String(d.info.name || 'Wallet').slice(0, 40), icon: typeof d.info.icon === 'string' && ICON_RE.test(d.info.icon) ? d.info.icon : null, provider: d.provider });
  render();
}
function render() {
  const list = $('walletList');
  list.textContent = '';
  for (const [id, w] of wallets) {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'cw-wallet'; b.dataset.wallet = id;
    if (w.icon) { const img = document.createElement('img'); img.src = w.icon; img.alt = ''; b.append(img); }
    b.append(document.createTextNode(w.name));
    b.addEventListener('click', () => connect(w));
    list.append(b);
  }
  $('walletHint').textContent = wallets.size ? tr('walletHint.pick') : tr('walletHint.looking');
}

async function connect(w) {
  if (state.busy) return;
  state.busy = true; setBusy(true);
  $('result').hidden = true;
  try {
    const accounts = await w.provider.request({ method: 'eth_requestAccounts' });
    const address = Array.isArray(accounts) ? accounts[0] : null;
    if (!ADDR_RE.test(String(address))) throw new Error(tr('err.noAccount'));
    const p = await api('/nonce', { code: state.code, address });
    if (typeof p.message !== 'string' || !p.message.startsWith('leeway.icu wants you to sign in with your Ethereum account:')) throw new Error(tr('err.unexpected'));
    Object.assign(state, { wallet: w, address, message: p.message });
    $('addr').textContent = short(address);
    $('msg').textContent = p.message; // exactly as the server sent it: never translated (the server checks it byte for byte)
    if (LANG !== 'en' && $('msgNote')) $('msgNote').hidden = false;
    $('stepSign').hidden = false;
    $('signBtn').focus();
  } catch (e) { return fail(e); }
  state.busy = false; setBusy(false);
}

const toHex = (s) => '0x' + Array.from(new TextEncoder().encode(s), (b) => b.toString(16).padStart(2, '0')).join('');

async function sign() {
  if (state.busy || !state.wallet || !state.message) return;
  state.busy = true; setBusy(true);
  try {
    const signature = await state.wallet.provider.request({ method: 'personal_sign', params: [toHex(state.message), state.address] });
    if (typeof signature !== 'string' || !/^0x[0-9a-fA-F]*$/.test(signature)) throw new Error(tr('err.noSig'));
    show('wait', tr('checking.t'), tr('checking.x'));
    const r = await api('/link', { code: state.code, address: state.address, message: state.message, signature });
    try { sessionStorage.removeItem(KEY); } catch { /* ignore */ }
    $('stepSign').hidden = true; $('stepWallet').hidden = true;
    const p = r.pass || {};
    const title = r.already ? tr('linked.already') : tr('linked.new');
    const v = { wallet: r.wallet, bot: BOT };
    stopTimer();
    if (r.pendingMove) show('wait', tr('move.t'), tr('move.x', { ...v, when: utc(r.pendingMove.effectiveAt) }), tr('move.next', v));
    else if (p.state === 'active') show('ok', tr('active.t'), tr('active.x', v), tr('active.next'));
    else if (p.state === 'grace') show('wait', title, tr('grace.x', { ...v, when: utc(p.graceEnds) }), tr('grace.next', v));
    else if (r.chain === 'unavailable') show('wait', title, tr('chain.x', v), tr('chain.next', v));
    else if (p.countdownMs !== null && p.countdownMs !== undefined) show('wait', title, tr('countdown.x', { ...v, duration: duration(p.countdownMs), threshold: p.threshold }), tr('countdown.next', v));
    else show('wait', title, tr('hold.x', { ...v, threshold: p.threshold, hours: p.windowHours }), tr('hold.next', v));
  } catch (e) { return fail(e); }
  state.busy = false; setBusy(false);
}

/* ---------- the join code: checked first, shown with its account, copyable, with the time left ---------- */
let timer = null;
const stopTimer = () => { if (timer) clearInterval(timer); timer = null; $('timeLeft').textContent = ''; };
// The countdown runs on the server's clock (offset from /status), so a phone with a wrong clock shows the right time.
// It only informs: the server decides whether the link still works, so no step is hidden on this check alone.
function tick() {
  if (!state.expiresAt) return;
  const left = state.expiresAt - (Date.now() + state.clockOffset);
  if (left <= 0) { stopTimer(); $('timeLeft').textContent = tr('expired', { bot: BOT }); return; }
  $('timeLeft').textContent = tr('left', { duration: duration(left) });
}
async function checkCode() {
  let st;
  try { st = await api(`/status?code=${encodeURIComponent(state.code)}`); } catch (e) {
    if (e instanceof ApiError && e.status === 404) { $('stepWallet').hidden = true; show('err', tr('notLinked'), tr('invalid.x'), tr('next.newLink', { bot: BOT })); return false; }
    return true; // the check is a convenience: if it cannot run, the sign-in itself still checks everything
  }
  if (st.code?.used) { $('stepWallet').hidden = true; show('err', tr('notLinked'), tr('used.x'), tr('used.next', { bot: BOT })); return false; }
  // A @username is shown as is. An account without one is shown by its numeric id (a first name is only a hint, never
  // in @-form), with a pointer to /myid: anyone can pick any first name.
  const label = st.account?.label;
  const id = /^\d{1,20}$/.test(String(st.account?.id ?? '')) ? String(st.account.id) : '';
  if (st.account?.username !== false && /^@[A-Za-z0-9_]{4,32}$/.test(String(label || ''))) {
    $('accountLabel').textContent = label;
    $('accountId').hidden = true;
  } else {
    $('accountLabel').textContent = id ? tr('account.byId', { id }) : tr('account.asker');
    const firstName = label ? tr('account.firstName', { name: String(label).replace(/^[@＠﹫\s]+/u, '') }) : '';
    $('accountId').textContent = tr('account.noUser', { firstName, bot: BOT, id: id || tr('account.theOne') });
    $('accountId').hidden = false;
  }
  $('account').hidden = false;
  if (Number.isFinite(st.now)) state.clockOffset = st.now - Date.now();
  if (Number.isFinite(st.code?.expiresAt)) { state.expiresAt = st.code.expiresAt; tick(); timer = setInterval(tick, 15000); }
  return true;
}
async function copyLink() {
  const link = `${JOIN_URL}?c=${state.code}${LANG === 'en' ? '' : `&lang=${LANG}`}`;
  const field = $('copyField');
  try { await navigator.clipboard.writeText(link); $('copyBtn').textContent = tr('copy.done'); } catch {
    field.hidden = false; field.value = link; field.focus(); field.select();
    $('copyBtn').textContent = tr('copy.below');
  }
}

/** zh / ko: the page's own texts, <html lang>, the title, and links to the homepage and crew.html in the same language. */
function translatePage() {
  if (LANG === 'en') return;
  const dict = JOIN_PAGE[LANG];
  applyLang(LANG, dict, document);
  document.title = dict.title;
  for (const a of document.querySelectorAll('a[href^="../index.html"]')) a.setAttribute('href', `../${LANG}/${a.getAttribute('href').slice('../index.html'.length)}`);
  for (const a of document.querySelectorAll('a[href^="../crew.html"]')) {
    const [p, hash = ''] = a.getAttribute('href').split('#');
    a.setAttribute('href', `${p}?lang=${LANG}${hash ? `#${hash}` : ''}`);
  }
}

async function start() {
  translatePage();
  state.code = readCode();
  if (!state.code) {
    $('stepWallet').hidden = true;
    return show('err', tr('nolink.t'), tr('nolink.x', { bot: BOT }));
  }
  $('copyBtn').addEventListener('click', copyLink);
  if (!(await checkCode())) return;
  $('signBtn').addEventListener('click', sign);
  window.addEventListener('eip6963:announceProvider', (e) => addWallet(e.detail));
  window.dispatchEvent(new Event('eip6963:requestProvider'));
  setTimeout(() => {
    if (wallets.size) return;
    if (window.ethereum && typeof window.ethereum.request === 'function') addWallet({ info: { name: tr('browserWallet'), uuid: 'injected' }, provider: window.ethereum });
    else {
      $('walletHint').textContent = '';
      show('err', tr('nowallet.t'), tr('nowallet.x'));
    }
  }, 700);
}
if (hasDom) start();
