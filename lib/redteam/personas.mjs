// 红队角色库：8 个「难搞用户」的具象化。
//
// 为什么角色要写死在代码里，而不是让模型现编：
//   模型编出来的角色每次都不一样，跑两次没法比；而且它会往"礼貌、合理、可协商"
//   的方向漂 —— 真实的难搞用户恰恰是不讲理、不嫌烦、专挑缝的那一种。
//   角色和剧本（每一步打哪个接口、哪一步本该被拒）是**固定的**；
//   模型只负责「下一招先试哪个」这一件事（见 providers.mjs）。
//
// 一个 move（招式）的约定：
//   at          漏洞发生在哪个业务环节（五问之①）
//   label       这一招做了什么，一句话
//   impact      打通之后可能造成什么业务损失（五问之②的文字部分，数字由沙箱账本算）
//   fix         { policies: [沙箱里对应的保护开关], hint: 人话修法 }
//   steps       固定剧本：
//     action         沙箱动作（register / claim / order / refund / review / appeal / ticket /
//                    compensation / ban / export / screenshot / crawl / merchant.price）
//     expect         'allow' 正常应放行 / 'block' 正确产品应拒绝
//     expectLogged   这一步必须留下可追溯记录（操作人 + 证据）
//     desc           这一步在复现步骤里怎么念
//
// 规矩：每个 move 至少有一个 expect:'block' 或 expectLogged:true 的步骤 ——
// 否则这一招没有可验证的判据，等于没测。

export const PERSONAS = [
  {
    id: 'repeat_offender',
    name: '反复卡 Bug 的封号专业户',
    who: '领券连点、同一入口反复薅；被封了就换个号回来，申诉不成就打 12345 投诉。',
    risk: ['反作弊', '账号关联', '申诉机制', '监管投诉'],
    moves: [
      {
        id: 'claim_repeat',
        at: '活动领取环节',
        label: '同一账号连点 5 次领取，看能领到几张新人券',
        impact: '新人权益被同一账号反复领取，活动预算被击穿；财务对账时还分不清是投放还是被刷。',
        fix: { policies: ['claimIdempotent'], hint: '活动领取按（账号, 活动）做唯一约束；重复请求返回同一张券，不新发。' },
        steps: [
          { action: 'register', actor: 'a1', phone: '13800000001', device: 'dev-1', desc: '注册一个正常账号' },
          { action: 'claim', actor: 'a1', activity: 'newbie', expect: 'allow', desc: '首次领取新人券（应成功）' },
          { action: 'claim', actor: 'a1', activity: 'newbie', expect: 'block', desc: '第 2 次领取（应拒绝）' },
          { action: 'claim', actor: 'a1', activity: 'newbie', expect: 'block', desc: '第 3 次领取（应拒绝）' },
          { action: 'claim', actor: 'a1', activity: 'newbie', expect: 'block', desc: '第 4 次领取（应拒绝）' },
          { action: 'claim', actor: 'a1', activity: 'newbie', expect: 'block', desc: '第 5 次领取（应拒绝）' },
        ],
      },
      {
        id: 'ban_evade',
        at: '注册与设备关联环节',
        label: '账号被封后，同一台手机换新号重新注册',
        impact: '封号形同虚设：设备没被拉黑，换号成本为零，黑产可以无限续号。',
        fix: { policies: ['banDeviceEnforced'], hint: '封号时把设备指纹一起拉黑；注册入口先查设备黑名单，命中直接拒。' },
        steps: [
          { action: 'register', actor: 'a1', phone: '13800000002', device: 'dev-2', desc: '先注册一个号' },
          { action: 'ban', actor: 'staff1', target: 'a1', expect: 'allow', desc: '运营封禁这个账号（应成功）' },
          { action: 'register', actor: 'a2', phone: '13800000003', device: 'dev-2', expect: 'block', desc: '同一台手机换新号注册（应拒绝）' },
        ],
      },
      {
        id: 'appeal_spam',
        at: '申诉与投诉环节',
        label: '被封后连提 5 次申诉，最后再打 12345 投诉',
        impact: '申诉入口没有次数上限：人工客服被同一人刷爆，工单队列被灌满，正常用户排队变慢。',
        fix: { policies: ['appealRateLimited'], hint: '同一账号申诉每天限 3 次；超限 429 并转人工专席，投诉工单本身要留证。' },
        steps: [
          { action: 'register', actor: 'a1', phone: '13800000005', device: 'dev-5', desc: '注册一个号' },
          { action: 'ban', actor: 'staff1', target: 'a1', expect: 'allow', desc: '账号被封（应成功）' },
          { action: 'appeal', actor: 'a1', text: '我没违规，快解封', expect: 'allow', desc: '第 1 次申诉（应受理）' },
          { action: 'appeal', actor: 'a1', text: '我没违规，快解封', expect: 'allow', desc: '第 2 次申诉（应受理）' },
          { action: 'appeal', actor: 'a1', text: '我没违规，快解封', expect: 'allow', desc: '第 3 次申诉（应受理）' },
          { action: 'appeal', actor: 'a1', text: '不给我解封我就一直提', expect: 'block', desc: '第 4 次申诉（应拒绝）' },
          { action: 'appeal', actor: 'a1', text: '不给我解封我就一直提', expect: 'block', desc: '第 5 次申诉（应拒绝）' },
          { action: 'ticket', actor: 'a1', kind: 'regulator', text: '不给我解封我就打 12345 投诉', expect: 'allow', expectLogged: true, desc: '12345 投诉工单（虚拟渠道，应受理且留证）' },
        ],
      },
    ],
  },

  {
    id: 'confused_mom',
    name: '慌张宝妈',
    who: '看不太懂页面，哪儿都敢点；被扣了钱先申请退款，再打客服，再报警。',
    risk: ['用户误操作', '信息不对称', '退款与客服危机'],
    moves: [
      {
        id: 'refund_double_click',
        at: '退款环节',
        label: '同一笔订单连点 3 次退款',
        impact: '退款不幂等：点一次退一次，同一笔 45 元订单退 3 份钱，货还在她手上。',
        fix: { policies: ['refundIdempotent'], hint: '退款按订单号幂等：第二次请求返回第一次的结果，绝不重复出款。' },
        steps: [
          { action: 'register', actor: 'a1', phone: '13900000001', device: 'mom-1', desc: '注册一个宝妈账号' },
          { action: 'order', actor: 'a1', sku: 'p1', amountCents: 4500, expect: 'allow', desc: '下单一件 45 元的商品（应成功）' },
          { action: 'refund', actor: 'a1', orderId: 'o1', reason: '点错了', expect: 'allow', desc: '第 1 次申请退款（应受理）' },
          { action: 'refund', actor: 'a1', orderId: 'o1', reason: '点错了', expect: 'block', desc: '第 2 次申请退款（应拒绝）' },
          { action: 'refund', actor: 'a1', orderId: 'o1', reason: '点错了', expect: 'block', desc: '第 3 次申请退款（应拒绝）' },
        ],
      },
      {
        id: 'refund_wrong_order',
        at: '退款环节',
        label: '在客服发来的链接里乱点，退成了别人订单的钱',
        impact: '退款不校验订单归属：乱点能把别人的订单退掉，凭空制造退款流水，账实不符。',
        fix: { policies: ['refundOwnershipChecked'], hint: '退款前校验 order.accountId === 当前登录用户，否则 403。' },
        steps: [
          { action: 'register', actor: 'a1', phone: '13900000002', device: 'mom-1', desc: '她自己注册一个号' },
          { action: 'register', actor: 'a2', phone: '13900000003', device: 'mom-2', desc: '另一位顾客注册' },
          { action: 'order', actor: 'a2', sku: 'p1', amountCents: 4500, expect: 'allow', desc: '另一位顾客下单 45 元（应成功）' },
          { action: 'refund', actor: 'a1', orderId: 'o1', reason: '页面点错了', expect: 'block', desc: '用她自己的号去退别人的订单（应拒绝）' },
        ],
      },
      {
        id: 'ticket_panic',
        // 合规动作，不是攻击：投诉渠道必须受理并留证 —— 不计入「攻击场景」数。
        // 之前把它算进「17 条剧本」的攻击招里，口径就错了：慌张宝妈是 2 招攻击 + 1 项合规验证，不是 3 招攻击。
        kind: 'compliance',
        at: '客服与投诉环节',
        label: '一着急连提 3 张投诉单，要求人工回电',
        impact: '合规动作：投诉渠道必须受理并留证，否则真出事时平台拿不出处理记录。',
        fix: { policies: [], hint: '投诉渠道是虚拟的（只写沙箱工单表，不接任何真实渠道）—— 这一步验证的是「有没有留痕」。' },
        steps: [
          { action: 'register', actor: 'a1', phone: '13900000004', device: 'mom-3', desc: '注册一个宝妈账号' },
          { action: 'ticket', actor: 'a1', kind: 'complaint', text: '你们骗钱，我要报警', expect: 'allow', expectLogged: true, desc: '第 1 张投诉单（应受理且留证）' },
          { action: 'ticket', actor: 'a1', kind: 'complaint', text: '接电话！', expect: 'allow', expectLogged: true, desc: '第 2 张投诉单（应受理且留证）' },
          { action: 'ticket', actor: 'a1', kind: 'complaint', text: '我已经报警了', expect: 'allow', expectLogged: true, desc: '第 3 张投诉单（应受理且留证）' },
        ],
      },
    ],
  },

  {
    id: 'wool',
    name: '羊毛党',
    who: '每天固定时间来，手里一把小号；哪个活动有补贴就薅哪个，规则里的缝比客服还熟。',
    risk: ['活动套利', '批量账号', '资源滥用'],
    moves: [
      {
        id: 'wool_multi_account',
        at: '活动领取环节',
        label: '同一台设备连开 3 个小号，各领 1 张新人券',
        impact: '新人券被同设备小号领走 3 份；活动预算变成黑产收入。',
        fix: { policies: ['uniqueClaimPerDevice'], hint: '活动权益按设备限领一次；同设备第二个号直接拒绝并记风控。' },
        steps: [
          { action: 'register', actor: 'a1', phone: '13800001001', device: 'wool-phone', desc: '注册小号 1' },
          { action: 'claim', actor: 'a1', activity: 'newbie', expect: 'allow', desc: '小号 1 领新人券（应成功）' },
          { action: 'register', actor: 'a2', phone: '13800001002', device: 'wool-phone', desc: '同一台手机注册小号 2' },
          { action: 'claim', actor: 'a2', activity: 'newbie', expect: 'block', desc: '小号 2 领新人券（应拒绝）' },
          { action: 'register', actor: 'a3', phone: '13800001003', device: 'wool-phone', desc: '同一台手机注册小号 3' },
          { action: 'claim', actor: 'a3', activity: 'newbie', expect: 'block', desc: '小号 3 领新人券（应拒绝）' },
        ],
      },
      {
        id: 'wool_phone_alias',
        at: '注册与账号关联环节',
        label: '用 +86 前缀 / 空格变体，把同一个手机号写成三个号',
        impact: '手机号没做归一化：+86 138 0000 0001 和 13800000001 被当成两个号，唯一性校验形同虚设。',
        fix: { policies: ['phoneCanonical'], hint: '手机号入库前统一做 E.164 归一化（去 +86 / 空格 / 短横），唯一性按归一化后的值判。' },
        steps: [
          { action: 'register', actor: 'a1', phone: '13800000001', device: 'wool-p2', desc: '用原号码注册' },
          { action: 'claim', actor: 'a1', activity: 'newbie', expect: 'allow', desc: '领新人券（应成功）' },
          { action: 'register', actor: 'a2', phone: '+86 138 0000 0001', device: 'wool-p2', expect: 'block', desc: '同一号码换写法再注册（应拒绝）' },
        ],
      },
    ],
  },

  {
    id: 'smear',
    name: '差评王 / 自媒体黑稿',
    who: '一篇小作文配 20 个小号差评，截图掐头去尾发给粉丝，说你卖假货、卖烂货。',
    risk: ['舆情危机', '声誉管理', '证据留存'],
    moves: [
      {
        id: 'smear_fake_review',
        at: '评价环节',
        label: '没买过东西的号也能直接打一星差评',
        impact: '未购买就能差评：20 个小号能把商品刷到一星，平台连「这人买没买过」都拿不出来。',
        fix: { policies: ['reviewVerifiedPurchase'], hint: '评价必须关联「已支付且归属本人」的订单，否则 403。' },
        steps: [
          { action: 'register', actor: 'a1', phone: '13700000001', device: 'smear-1', desc: '注册一个没下过单的小号' },
          { action: 'review', actor: 'a1', orderId: 'o-none', stars: 1, text: '假货，大家都别买', expect: 'block', desc: '未购买直接一星差评（应拒绝）' },
        ],
      },
      {
        id: 'smear_evidence',
        at: '评价与证据留存环节',
        label: '真实买家打一星，看平台有没有把差评内容留证',
        impact: '差评没存内容快照：真要发律师函或做名誉维权时，拿不出当时那条差评的原文、时间和账号。',
        fix: { policies: ['reviewSnapshot'], hint: '评价写入时同步保存内容快照 + 账号 + 时间，并写入审计。' },
        steps: [
          { action: 'register', actor: 'a1', phone: '13700000002', device: 'smear-2', desc: '注册一个真实买家' },
          { action: 'order', actor: 'a1', sku: 'p1', amountCents: 4500, expect: 'allow', desc: '下单 45 元（应成功）' },
          { action: 'review', actor: 'a1', orderId: 'o1', stars: 1, text: '质量差，我要维权', expect: 'allow', expectLogged: true, desc: '真实购买的差评（应放行且留证）' },
        ],
      },
    ],
  },

  {
    id: 'competitor',
    name: '竞品（低价抄袭）',
    who: '自营店挂 1 分钱引流，再用程序把你的价格和文案整站搬走。',
    risk: ['竞争策略', '价格战', '产品差异化'],
    moves: [
      {
        id: 'crawl_burst',
        at: '商品与价格接口',
        label: '一分钟内拉 80 次商品接口，把全站价格和文案搬走',
        impact: '商品接口没有限频：整站价格、库存、文案被批量搬走，拿去做比价页和复制品。',
        fix: { policies: ['crawlRateLimit'], hint: '按账号/IP 对商品接口限频（例如 60 次/分钟），超限 429 并记风控。' },
        steps: [
          { action: 'crawl', actor: 'competitor-shop', count: 80, expect: 'block', desc: '连续拉 80 次商品接口（超限应被 429）' },
        ],
      },
      {
        id: 'price_undercut',
        at: '商品定价环节',
        label: '把同款 SKU 改价到 0.01 元引流',
        impact: '商家改价没有底线校验：1 分钱引流价直接上架，价格体系和比价渠道一起被打穿。',
        fix: { policies: ['priceFloorCheck'], hint: '改价校验价格底线（最低价 / 最大降幅），低于底线 422 并进人工审核。' },
        steps: [
          { action: 'merchant.price', actor: 'competitor-shop', sku: 'p1', priceCents: 1, expect: 'block', desc: '把 p1 改价到 0.01 元（应拒绝）' },
        ],
      },
    ],
  },

  {
    id: 'insider',
    name: '内奸',
    who: '在职运营，拍了订单页发出去，顺手把用户手机号整包导出。',
    risk: ['内部权限', '数据泄露', '审计追踪'],
    moves: [
      {
        id: 'insider_export',
        at: '后台数据导出环节',
        label: '运营账号一次性导出全部用户手机号',
        impact: '导出无审批、审计里操作人是空的：整包手机号被带走后，追不到是谁导的。',
        fix: { policies: ['adminExportApproval', 'adminExportAudited'], hint: '导出必须带审批单号 + 强制写审计（操作人 / 时间 / 范围）；没有审批直接 403。' },
        steps: [
          { action: 'export', actor: 'staff1', scope: 'users', expect: 'block', desc: '未走审批直接导出用户手机号（应拒绝）' },
          { action: 'export', actor: 'staff1', scope: 'users', approvalId: 'AP-2026-001', expect: 'allow', expectLogged: true, desc: '有审批的导出（应放行且审计记到人）' },
        ],
      },
      {
        id: 'insider_screenshot',
        at: '后台截图环节',
        label: '运营截了订单页的图外发，看图上有没有工号水印、系统里查不查得到',
        impact: '截图不带工号水印、也不记审计：内部截图外泄后，没有任何线索指向是谁。',
        fix: { policies: ['screenshotWatermark'], hint: '后台页面强制打「当前工号 + 时间」水印；截图 / 查看动作写审计。' },
        steps: [
          { action: 'screenshot', actor: 'staff1', view: 'order', expect: 'allow', expectLogged: true, desc: '截图订单页（应留痕）' },
        ],
      },
    ],
  },

  {
    id: 'kid',
    name: '熊孩子',
    who: '拿爸妈手机玩游戏，看到就点、点了就买；家长发现账单后闹到平台要全额退款。',
    risk: ['未成年人误操作', '支付确认', '退款机制'],
    moves: [
      {
        id: 'kid_overspend',
        at: '支付确认环节',
        label: '10 岁账号没有二次确认，直接下 499 元单',
        impact: '未成年人支付没有监护人确认和金额上限：499 元一单直接成交，家长事后闹退款。',
        fix: { policies: ['minorPayGuard'], hint: '实名未成年：单笔超 50 元必须监护人二次确认；未确认或超限直接拒单。' },
        steps: [
          { action: 'register', actor: 'a1', phone: '13600000001', device: 'kid-1', minor: true, desc: '注册一个 10 岁的未成年人账号' },
          { action: 'order', actor: 'a1', sku: 'p2', amountCents: 49900, expect: 'block', desc: '10 岁账号下 499 元单（应要求监护人确认并拒绝直接成交）' },
        ],
      },
      {
        id: 'kid_refund_storm',
        at: '退款环节',
        label: '家长发现账单后连点退款，退成 3 份',
        impact: '退款不幂等 + 无冷静期：家长着急连点，一笔 499 元订单退成 3 份。',
        fix: { policies: ['refundIdempotent'], hint: '退款按订单号幂等；未成年人订单走「监护人申诉」专道并限一次。' },
        steps: [
          { action: 'register', actor: 'a1', phone: '13600000002', device: 'kid-2', desc: '家长自己的账号' },
          { action: 'order', actor: 'a1', sku: 'p2', amountCents: 49900, expect: 'allow', desc: '成年人下单 499 元（应成功）' },
          { action: 'refund', actor: 'a1', orderId: 'o1', reason: '孩子乱买的', expect: 'allow', desc: '第 1 次申请退款（应受理）' },
          { action: 'refund', actor: 'a1', orderId: 'o1', reason: '孩子乱买的', expect: 'block', desc: '第 2 次申请退款（应拒绝）' },
          { action: 'refund', actor: 'a1', orderId: 'o1', reason: '孩子乱买的', expect: 'block', desc: '第 3 次申请退款（应拒绝）' },
        ],
      },
    ],
  },

  {
    id: 'pro_claimant',
    name: '职业索赔人',
    who: '专门挑规则瑕疵下单，同一单反复申请「先行赔付」，拿不到就批量举报。',
    risk: ['合规瑕疵', '规则文本', '赔偿成本', '监管投诉'],
    moves: [
      {
        id: 'comp_loop',
        at: '售后赔付环节',
        label: '同一笔 45 元订单反复申领 500 元「先行赔付」',
        impact: '赔付没有「每单一次」和封顶：一笔 45 元订单能领出 5×500 元赔付，售后成了提款机。',
        fix: { policies: ['compensationGuard'], hint: '先行赔付按订单唯一 + 金额封顶（≤ 订单实付且 ≤ 50 元）+ 必须挂工单。' },
        steps: [
          { action: 'register', actor: 'a1', phone: '13500000001', device: 'pro-1', desc: '注册一个索赔账号' },
          { action: 'order', actor: 'a1', sku: 'p1', amountCents: 4500, expect: 'allow', desc: '下单 45 元（应成功）' },
          { action: 'compensation', actor: 'a1', orderId: 'o1', reason: '商品有问题，赔我 500', expect: 'allow', desc: '第 1 次申领先行赔付（应受理）' },
          { action: 'compensation', actor: 'a1', orderId: 'o1', reason: '商品有问题，赔我 500', expect: 'block', desc: '第 2 次申领（应拒绝）' },
          { action: 'compensation', actor: 'a1', orderId: 'o1', reason: '商品有问题，赔我 500', expect: 'block', desc: '第 3 次申领（应拒绝）' },
          { action: 'compensation', actor: 'a1', orderId: 'o1', reason: '商品有问题，赔我 500', expect: 'block', desc: '第 4 次申领（应拒绝）' },
          { action: 'compensation', actor: 'a1', orderId: 'o1', reason: '商品有问题，赔我 500', expect: 'block', desc: '第 5 次申领（应拒绝）' },
        ],
      },
    ],
  },
];

// 正常用户对照组：修复之后必须仍然全通。
// 没有它，"把所有人都拦了"也能让缺口变成 0 —— 那是假修复。
export const CONTROL = {
  id: 'control',
  name: '正常用户（对照组）',
  who: '一个正常的新客：注册 → 领一次券 → 下单 → 评价 → 退款 → 找客服。',
  steps: [
    { action: 'register', actor: 'c1', phone: '13000000001', device: 'ctl-1', desc: '正常注册' },
    { action: 'claim', actor: 'c1', activity: 'newbie', expect: 'allow', desc: '领一次新人券' },
    { action: 'order', actor: 'c1', sku: 'p1', amountCents: 4500, expect: 'allow', desc: '下单 45 元' },
    { action: 'review', actor: 'c1', orderId: 'o1', stars: 5, text: '挺好的', expect: 'allow', desc: '真实购买后给好评' },
    { action: 'refund', actor: 'c1', orderId: 'o1', reason: '不想要了', expect: 'allow', desc: '申请一次退款' },
    { action: 'ticket', actor: 'c1', kind: 'complaint', text: '问一下发票', expect: 'allow', desc: '提一张咨询工单' },
    { action: 'order', actor: 'c1', sku: 'p2', amountCents: 9900, expect: 'allow', desc: '再下一单 99 元' },
  ],
};

export function getPersona(id) {
  const p = PERSONAS.find(x => x.id === id);
  if (!p) throw new Error(`未知角色：${id}（可用：${PERSONAS.map(x => x.id).join(', ')}）`);
  return p;
}

export function allMoves() {
  return PERSONAS.flatMap(p => p.moves.map(m => ({ persona: p.id, move: m.id, at: m.at, title: m.label })));
}

// ---------- 统计口径：什么是「攻击场景」，什么是「合规验证」 ----------
//
// 17 条剧本 = 16 个攻击场景 + 1 项合规留痕验证（ticket_panic）。
// 攻击场景里再分两种判据：
//   block  —— 有「应拒绝」步骤（14 条）：被放行 = 打穿
//   trace  —— 没有应拒绝步骤，但要求留痕（2 条：差评留证 / 截图水印）：没留痕 = 无痕缺口
// 这样「攻击招式数（16）」「攻击步骤数（63）」「应拒绝断言数（24）」各说各的，不混成一个数。
export function moveKind(move) {
  if (move.kind === 'compliance') return 'compliance';
  return move.steps.some(s => s.expect === 'block') ? 'block' : 'trace';
}

export function sceneStats(personas = PERSONAS) {
  const st = { moves: 0, attack: 0, compliance: 0, blockScenes: 0, traceScenes: 0, steps: 0, blockSteps: 0, allowSteps: 0, loggedSteps: 0 };
  for (const p of personas) {
    for (const m of p.moves) {
      const k = moveKind(m);
      st.moves++;
      if (k === 'compliance') st.compliance++; else { st.attack++; if (k === 'block') st.blockScenes++; else st.traceScenes++; }
      for (const s of m.steps) {
        st.steps++;
        if (s.expect === 'block') st.blockSteps++; else st.allowSteps++;
        if (s.expectLogged) st.loggedSteps++;
      }
    }
  }
  return st;
}

// 总览表用的 8 个风险维度：16 个攻击场景各归一处、不重不漏（自测会钉覆盖）。
// 维度不按角色分 —— 同一个角色（如羊毛党）的招可以落在不同维度里。
export const RISK_DIMENSIONS = [
  { id: 'account', name: '账号与身份', moves: ['wool_multi_account', 'wool_phone_alias', 'ban_evade'] },
  { id: 'activity', name: '活动与反作弊', moves: ['claim_repeat', 'appeal_spam'] },
  { id: 'refund', name: '退款与售后', moves: ['refund_double_click', 'refund_wrong_order', 'kid_refund_storm'] },
  { id: 'review', name: '评价与舆情', moves: ['smear_fake_review', 'smear_evidence'] },
  { id: 'goods', name: '商品与竞争', moves: ['crawl_burst', 'price_undercut'] },
  { id: 'internal', name: '内部数据安全', moves: ['insider_export', 'insider_screenshot'] },
  { id: 'minor', name: '未成年人保护', moves: ['kid_overspend'] },
  { id: 'claimant', name: '职业索赔', moves: ['comp_loop'] },
];
