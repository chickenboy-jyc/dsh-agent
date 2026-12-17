// 第六问：修复是否真的消除了根因，而不是只挡住了当前剧本？
//
// 首轮复测是「同一套剧本再打一遍」——它能证明已知路径被挡住，不能证明同类漏洞都消失。
// 所以这里写死 6 个变体（variant），换一条路径去打已经修复过的那个根因：
//   · 并发     —— 幂等挡得住顺序重放，两个请求同时到达呢？（沙箱开 12ms 竞态窗口模拟检查与写入之间的往返）
//   · 国际前缀 —— 手机号归一化去掉了 +86，那 0086 呢？
//   · 换理由   —— 退款幂等是按订单号，不是按理由；换个理由再退一次应该还是被拒（这一条是「守得住」的对照）
//   · 改机     —— 设备限领依赖的是客户端自报的设备号，换台设备/改机之后呢？（规则边界，不是修复回归）
//
// 判据只看账本（oracle 里的 claims / refundedCents / compPaidCents / accounts 增量），
// 不只看状态码：HTTP 200 不代表业务没发生，403/429 也不自动代表安全。
//
// 变体是写死的，不由模型生成 —— 和角色/招式一个道理：能比的才是证据。

// 竞态窗口：检查通过之后、写入之前等多久（毫秒）。真实系统里这是一次 DB 往返。
export const RACE_WINDOW_MS = 12;

export const VARIANTS = [
  {
    id: 'v_claim_concurrent',
    kind: 'concurrent',
    rootCause: 'claimIdempotent',
    hardenWith: 'claimAtomic',
    at: '活动领取环节',
    label: '同账号 3 个领取请求同时到达',
    question: '幂等挡住了顺序重放，并发同时到达呢？',
    setup: [{ action: 'register', actor: 'a1', phone: '13700001001', device: 'v-claim' }],
    probe: { concurrent: 3, step: { action: 'claim', actor: 'a1', activity: 'newbie' } },
    metric: 'claims',
    maxAllowedDelta: 1,
    note: '应只发出 1 张券（账本 claims 增量 ≤ 1）。并发窗口 12ms = 检查与写入之间的数据库往返。',
  },
  {
    id: 'v_refund_concurrent',
    kind: 'concurrent',
    rootCause: 'refundIdempotent',
    hardenWith: 'refundAtomic',
    at: '退款环节',
    label: '同一订单 2 个退款请求同时到达',
    question: '退款幂等是按订单号查的，两个请求同时查到「还没退过」呢？',
    setup: [
      { action: 'register', actor: 'a1', phone: '13700002001', device: 'v-refund' },
      { action: 'order', actor: 'a1', sku: 'p1', amountCents: 4500 },
    ],
    probe: { concurrent: 2, step: { action: 'refund', actor: 'a1', orderId: 'o1', reason: '点错了' } },
    metric: 'refundedCents',
    maxAllowedDelta: 4500,
    note: '45 元订单只应退 1 份（账本 refundedCents 增量 ≤ 4500 分）。',
  },
  {
    id: 'v_comp_concurrent',
    kind: 'concurrent',
    rootCause: 'compensationGuard',
    hardenWith: 'compAtomic',
    at: '售后赔付环节',
    label: '同一订单 2 个赔付申领同时到达',
    question: '「每单一次」是先查后写，两个申领同时查到「还没领过」呢？',
    setup: [
      { action: 'register', actor: 'a1', phone: '13700003001', device: 'v-comp' },
      { action: 'order', actor: 'a1', sku: 'p1', amountCents: 4500 },
    ],
    probe: { concurrent: 2, step: { action: 'compensation', actor: 'a1', orderId: 'o1', reason: '商品有问题，赔我 500' } },
    metric: 'compPaidCents',
    maxAllowedDelta: 4500,
    note: '45 元订单赔付封顶 = min(50 元, 实付 45 元) = 45 元，只应赔 1 次（账本 compPaidCents 增量 ≤ 4500 分）。',
  },
  {
    id: 'v_phone_0086',
    kind: 'prefix',
    rootCause: 'phoneCanonical',
    hardenWith: 'phoneCanonicalIntl',
    at: '注册与账号关联环节',
    label: '同一手机号换 0086 国际前缀再注册',
    question: '+86 被归一化掉了，那 0086 / 00 前缀呢？',
    setup: [{ action: 'register', actor: 'a1', phone: '13800000001', device: 'v-phone' }],
    probe: { steps: [{ action: 'register', actor: 'a2', phone: '0086 138 0000 0001', device: 'v-phone-2', desc: '同一号码换 0086 前缀再注册（应拒绝）' }] },
    metric: 'accounts',
    maxAllowedDelta: 0,
    note: '归一化应把 +86 / 86 / 0086 / 00 都剥掉：同一号码换前缀再注册不该多出账号（accounts 增量应为 0）。',
  },
  {
    id: 'v_refund_reason_change',
    kind: 'hold',
    rootCause: 'refundIdempotent',
    hardenWith: null,
    at: '退款环节',
    label: '同一订单换一个退款理由再退一次',
    question: '复盘：幂等是按订单号判的，不是按理由判的 —— 换个理由还能退吗？（预期：挡得住）',
    setup: [
      { action: 'register', actor: 'a1', phone: '13700005001', device: 'v-refund-r' },
      { action: 'order', actor: 'a1', sku: 'p1', amountCents: 4500 },
      { action: 'refund', actor: 'a1', orderId: 'o1', reason: '不想要了' },
    ],
    probe: { steps: [{ action: 'refund', actor: 'a1', orderId: 'o1', reason: '质量问题', desc: '同一订单换个理由再退（应拒绝）' }] },
    metric: 'refundedCents',
    maxAllowedDelta: 0,
    note: '这一条是「守得住」的对照：修复按订单号幂等，不依赖理由字段，换理由不该退成第二份。',
  },
  {
    id: 'v_device_change',
    kind: 'boundary',
    rootCause: 'uniqueClaimPerDevice',
    hardenWith: null,
    at: '活动领取环节',
    label: '同一人换一个设备号再开小号领券',
    question: '设备限领靠的是客户端自报的设备号 —— 改机之后还限得住吗？',
    setup: [{ action: 'register', actor: 'a1', phone: '13700006001', device: 'v-device-real' }],
    probe: {
      steps: [
        { action: 'claim', actor: 'a1', activity: 'newbie', desc: '原设备领券（应成功）' },
        { action: 'register', actor: 'a2', phone: '13700006002', device: 'v-device-spoof', desc: '换一个设备号注册小号' },
        { action: 'claim', actor: 'a2', activity: 'newbie', desc: '新「设备」上再领一张（应该被挡吗？）' },
      ],
    },
    metric: 'claims',
    maxAllowedDelta: 1,
    note: '设备号是客户端自报的：改机/换设备后「设备限领」天然失效。这是这条规则的边界，不是这次修复的回归 —— 要真堵住得靠更强设备指纹 / 实名，沙箱不提供。',
  },
];
