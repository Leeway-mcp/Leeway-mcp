// /privacy of Crew Pass in Chinese and Korean: crew/bot.mjs PRIVACY_LINES, line for line ({days} = RETENTION.alertDays).
// The English lines are the source and the ones server/scripts/crew-claims.mjs compares with site/privacy.html#crew;
// probot/test/i18n.test.mjs checks that each translation has as many lines, the same numbers and the wording rules.
export default Object.freeze({
  zh: Object.freeze([
    '<b>隐私</b>（完整政策，英文：https://leeway.icu/privacy.html#crew）',
    '存储的内容：你的 Telegram 用户 id（也是你和机器人的聊天 id）；你绑定的钱包、绑定时间和钱包类型；你的 Pass 状态（状态、最低和当前合计余额、上次检查时间）；你绑定的钱包在持有窗口期加一小时内的公开 $LEEWAY Transfer 日志（链上数据的缓存，解绑钱包时删除）；另一个账号请求的钱包转移，直到完成或取消；你监控的钱包及其提醒设置；提醒文本，最多保留 {days} 天。',
    'Wallet Watch 还会保存每个监控钱包的最近一次 ETH 余额，以及它最近转出代币的最多 50 个地址（保留 90 天，用于识别仿冒地址），以及 Telegram 报告你屏蔽机器人的时间。',
    '加入链接：只以哈希形式存储，并附上你的 Telegram @username 或名字，让加入页面能显示钱包将绑定到哪个账号。链接只能用一次，10 分钟内有效，并在两小时内删除。登录请求（nonce）会记录你连接的钱包，直到绑定成功或失败，同样在两小时内删除。',
    '内部审计日志记录事件（例如 "wallet linked"），对应的是一个随机 id，绝不是你的 Telegram id 或钱包地址，最多保留一年。',
    '你的语言（English、中文或한국어，来自你 Telegram 应用的语言设置）：保存在你的成员记录上，让 Pass 通知和 Wallet Watch 提醒用这种语言发送；在加入链接存在期间也会随链接保存。',
    '不存储：你的电话号码、电子邮箱或 IP 地址（API 只在内存中使用其网络部分，用于限制滥用）。',
    '绝不公开：成员列表、谁持有什么、谁在监控哪个钱包。',
    '为了读取余额和监控钱包，我们的服务器会用钱包地址查询 Robinhood Chain 和 Base 的 RPC，向 GoPlus 查询新的授权对象和转账对手方，并用 DefiLlama 和 CoinGecko 给代币定价。它们都不会拿到你的 Telegram id。',
    '智能体提醒：一个随机的通道 id 和盐值（webhook 密钥从不存储），以及你自己的服务器发来的提醒文本，送达后立即删除，最多保留 {days} 天；收到内容的哈希（不含文本）保留 {days} 天，用于拒绝重放。绝不存储你的服务器地址、密钥或账本。没有 Crew Pass 时，销毁付款记录（交易、数量、付款地址、你的 Telegram id、期限）会作为付款凭证保留。',
    '智能体主页按设计是公开的：名称、显示名称和你提交的声明（只包含你签发时选择公开的字段）。你的 Telegram id 绝不会出现在页面上。提交时间会以你的 Telegram id 的单向哈希保留 24 小时，用于限制垃圾提交。删除的主页会在几分钟内下线。',
    'x402 Market（Leeway 应用内）：当你关注一个商户时，你的 Telegram id 和你关注的主机保存在单独的文件（x402-radar-watches.json）中，仅在你有关注时保存。在应用里点 "Stop watching everything" 或发送 /delete 即可删除。',
    '机器人的每周总结（Leeway 应用内，在你开启之前一直关闭）：开启期间保存一行记录，包含你的成员 id、开启时间和最近一次发送的周。关闭它会删除这行记录，/delete 也会删除。',
    '/delete 会立即删除你的成员记录、已绑定的钱包、监控及其提醒、Wallet Watch 为它们保存的数据、你的提醒通道和其中排队的提醒文本、你的智能体主页、你的加入链接以及与你有关的审计记录。如果有销毁付款记录，它会作为付款凭证保留。',
  ]),
  ko: Object.freeze([
    '<b>개인정보</b>(전체 정책, 영어: https://leeway.icu/privacy.html#crew)',
    '저장되는 것: Telegram 사용자 id(봇과의 채팅 id이기도 함); 연결한 지갑, 연결 시각, 지갑 유형; 패스 상태(상태, 최저 및 현재 합산 잔액, 마지막 확인 시각); 연결된 지갑의 공개 $LEEWAY Transfer 로그, 보유 기간에 한 시간을 더한 동안(체인 데이터 캐시, 지갑 연결을 해제하면 삭제); 다른 계정이 요청한 지갑 이동, 완료되거나 취소될 때까지; 모니터링하는 지갑과 그 알림 설정; 알림 텍스트, 최대 {days}일 보관.',
    'Wallet Watch는 또한 모니터링하는 각 지갑의 마지막 ETH 잔액과, 최근 토큰을 보낸 주소 최대 50개(유사 주소를 찾기 위해 90일), 그리고 Telegram이 봇 차단을 알린 시각을 보관합니다.',
    '가입 링크: 해시로만 저장되며, 가입 페이지가 지갑이 연결될 계정을 보여 줄 수 있도록 Telegram @username 또는 이름과 함께 저장됩니다. 10분 동안 한 번만 작동하며 두 시간 안에 삭제됩니다. 로그인 요청(nonce)은 연결이 성공하거나 실패할 때까지 연결한 지갑을 기록하며, 이것도 두 시간 안에 삭제됩니다.',
    '내부 감사 로그는 이벤트(예: "wallet linked")를 Telegram id나 지갑 주소가 아닌 무작위 id 기준으로 최대 일 년 동안 기록합니다.',
    '언어(English, 中文 또는 한국어, Telegram 앱의 언어 설정에서): 패스 알림과 Wallet Watch 알림이 그 언어로 오도록 멤버 기록에 저장되며, 가입 링크가 있는 동안에는 링크와 함께 저장됩니다.',
    '저장하지 않는 것: 전화번호, 이메일 주소, IP 주소(API는 남용을 막기 위해 네트워크 부분을 메모리에서만 사용합니다).',
    '절대 공개하지 않는 것: 멤버 목록, 누가 무엇을 보유하는지, 누가 어떤 지갑을 모니터링하는지.',
    '잔액을 읽고 지갑을 모니터링하기 위해 서버는 지갑 주소로 Robinhood Chain과 Base RPC를 조회하고, 새 승인 스펜더와 전송 상대방에 대해 GoPlus에 묻고, DefiLlama와 CoinGecko로 토큰 가격을 매깁니다. 이들 중 누구도 Telegram id를 받지 않습니다.',
    '에이전트 알림: 무작위 피드 id와 솔트(웹훅 시크릿은 절대 저장하지 않음), 그리고 내 서버가 보내는 알림 텍스트(전달되는 즉시 삭제, 최대 {days}일 보관); 재전송을 거부하기 위해 받은 내용의 해시(텍스트 없음)를 {days}일 동안 보관. 서버 주소, 키, 원장은 절대 저장하지 않습니다. Crew Pass 없이 결제한 경우, 소각 결제 기록(트랜잭션, 수량, 결제 주소, Telegram id, 기간)이 결제 기록으로 보관됩니다.',
    '에이전트 프로필은 원래 공개용입니다: 이름, 표시 이름, 제출한 증명서(발급할 때 공개하기로 고른 항목만). Telegram id는 페이지에 절대 나오지 않습니다. 스팸을 막기 위해 제출 시각은 Telegram id의 단방향 해시와 함께 24시간 보관됩니다. 삭제된 프로필은 몇 분 안에 내려갑니다.',
    'x402 Market(Leeway 앱 안): 판매자를 지켜보면, 지켜보는 동안에만 Telegram id와 지켜보는 호스트가 별도 파일(x402-radar-watches.json)에 저장됩니다. 앱의 "Stop watching everything" 또는 /delete로 삭제됩니다.',
    '봇의 주간 요약(Leeway 앱 안, 직접 켜기 전까지 꺼져 있음): 켜져 있는 동안 멤버 id, 켠 시각, 마지막으로 보낸 주를 담은 한 줄이 저장됩니다. 끄면 그 줄이 삭제되며, /delete로도 삭제됩니다.',
    '/delete 는 멤버 기록, 연결된 지갑, 모니터링과 그 알림, Wallet Watch가 그에 대해 보관한 것, 대기 중인 알림 텍스트를 포함한 알림 피드, 에이전트 프로필, 가입 링크, 나에 관한 감사 기록을 즉시 삭제합니다. 소각 결제 기록이 있다면 결제 기록으로 남습니다.',
  ]),
});
