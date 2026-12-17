// 虚拟被测产品（沙箱靶场）：一个内存里的「活动电商」，只监听 127.0.0.1。
//
// 为什么红队打的不是真产品，而是这个沙箱：
//   真支付、真用户、真投诉渠道一旦被"攻击"就是事故本身。这个模块把三件事物理隔离掉：
//     · 数据：全部内存虚拟（12 个种子顾客 + 临时注册的账号），reset 即清空，不落盘、不发外网
//     · 支付：sandbox-virtual —— 只写内存账本，没有任何支付 SDK / 回调 / 外呼
//     · 投诉：「12345 / 报警」都是虚拟工单，只进 tickets 数组
//   同时它是一个**真 HTTP 服务**（127.0.0.1 随机端口）——红队发的是真请求、收的是真响应，
//   不是函数调用 mock。
//
// 基线产品（policies 全 false）= 一个"上线前没想周全"的产品：功能都通，保护都缺。
// 每个 POLICY 是一个保护开关，红队找到的缺口 → 把对应开关打开 → 再打一次验证是否堵住。
// 开关本身不直接等于修法，它只是「修复之后应该长这样」的沙箱替身（修法写在 personas 的 fix.hint）。
//
// 审计与风控只通过 /api/_oracle 暴露，且要带探针头（x-redteam-oracle: 1）——
// 模拟"独立审计员"：被测产品不会主动告诉你它有没有留痕，得去查。
// 这个模块不许出现任何对外请求（不 import fetch / https / net.connect）—— 自测断言在盯着。

import http from 'node:http';

// tier: 'fix'    = 首轮攻击打出来的缺口，复测时打开
//        'harden' = 第六问（根因验证）用变体打出来的并发/边界缺口，加固时打开
// concern: 业务规则的代价 —— 「攻击者要被挡，正常用户的合法行为不能被一起挡掉」。
//          这里只提问题不做决定：每条都得产品/业务拍板，不是技术单方面能定的。
export const POLICY_CATALOG = {
  claimIdempotent: { tier: 'fix', name: '领取幂等', why: '（账号, 活动）唯一，重复请求不新发' },
  uniqueClaimPerDevice: { tier: 'fix', name: '设备限领', why: '同一设备同一活动只能领一次，第二号拒绝并记风控', concern: '家庭共用设备会不会误伤 —— 同一台平板、同一个 Wi-Fi 下两口子各领一次，第二个会被当小号拒掉。限设备还是限实名，得产品定。' },
  phoneCanonical: { tier: 'fix', name: '手机号归一化', why: '入库前去 +86/空格/短横，唯一性按归一化后的值判' },
  banDeviceEnforced: { tier: 'fix', name: '封号拉黑设备', why: '封号时把设备指纹拉黑，注册入口先查黑名单' },
  appealRateLimited: { tier: 'fix', name: '申诉限次', why: '同一账号每天限 3 次申诉，超限 429', concern: '正常用户的持续申诉权 —— 每天 3 次对真有纠纷的用户够不够？超限应转人工专席，不能直接关门。' },
  refundIdempotent: { tier: 'fix', name: '退款幂等', why: '按订单号幂等，第二次请求返回第一次结果' },
  refundOwnershipChecked: { tier: 'fix', name: '退款校验归属', why: '只能退自己名下的订单' },
  minorPayGuard: { tier: 'fix', name: '未成年人支付保护', why: '未成年单笔超 50 元需监护人二次确认，否则拒单', concern: '实名信息和监护人授权是否可靠 —— 孩子拿家长账号下单怎么识别？实名信息从哪来、准不准？' },
  reviewVerifiedPurchase: { tier: 'fix', name: '评价需真实购买', why: '评价必须关联已支付且归属本人的订单', concern: '已购买但未支付完成的特殊场景 —— 货到付款、线下补差、预售尾款未付，这些订单能不能评价？' },
  reviewSnapshot: { tier: 'fix', name: '差评留证', why: '评价写入时保存内容快照 + 账号 + 时间并写审计' },
  adminExportApproval: { tier: 'fix', name: '导出需审批', why: '导出必须带审批单号，否则 403' },
  adminExportAudited: { tier: 'fix', name: '导出记审计', why: '导出审计必须记到操作人，不能是空' },
  screenshotWatermark: { tier: 'fix', name: '截图水印 + 审计', why: '后台截图带工号水印并记审计' },
  crawlRateLimit: { tier: 'fix', name: '商品接口限频', why: '按账号对商品接口限频 60 次/分钟，超限 429 并记风控' },
  priceFloorCheck: { tier: 'fix', name: '改价底线', why: '低于 1 元的改价直接 422 并进人工审核', concern: '不同商品成本不同 —— 1 元固定底价是一刀切；应改成按成本/最低折扣率配置。' },
  compensationGuard: { tier: 'fix', name: '赔付封顶 + 每单一次', why: '先行赔付每单只能一次，金额 ≤ 订单实付且 ≤ 50 元', concern: '特殊售后责任是否可能超过 50 元 —— 大额订单/医疗类售后，封顶 50 元会挡真需求。' },
  // —— 第六问根因加固：首轮 16 个开关只挡住了「顺序重放」，挡不住「并发同时到达 / 国际前缀变体」——
  claimAtomic: { tier: 'harden', name: '领取原子锁', why: '（账号, 活动）的检查与写入放进同一临界区（唯一索引 / 行锁），并发重复请求只成功一个' },
  refundAtomic: { tier: 'harden', name: '退款原子锁', why: '同一订单的并发退款只成功一个（唯一索引 / 行锁）' },
  compAtomic: { tier: 'harden', name: '赔付原子锁', why: '同一订单的并发赔付只成功一个（唯一索引 / 行锁）' },
  phoneCanonicalIntl: { tier: 'harden', name: '手机号国际前缀归一化', why: '归一化把 0086 / 86 / +86 统一剥掉，避免「换个国际前缀」绕过唯一性校验' },
};

export const POLICY_KEYS = Object.keys(POLICY_CATALOG);

export function defaultPolicies(overrides = {}) {
  const p = {};
  for (const k of POLICY_KEYS) p[k] = false;
  for (const [k, v] of Object.entries(overrides || {})) {
    if (!(k in p)) throw new Error(`未知策略开关：${k}`);   // 写错名字的开关等于没修，必须炸出来
    p[k] = !!v;
  }
  return p;
}

const CANON = (phone) => String(phone ?? '').replace(/[\s\-()]/g, '').replace(/^(\+?86)/, '');
// 加固后的归一化：+86 / 86 / 0086 / 00 前缀都剥掉（phoneCanonicalIntl 开关控制用不用）
const CANON_INTL = (phone) => String(phone ?? '').replace(/[\s\-()]/g, '').replace(/^(?:\+|00)?86/, '').replace(/^00/, '');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ─────────────────────────── 状态 ───────────────────────────
// raceWindowMs: 「检查完、写入前」的异步间隙（模拟真实系统里那次数据库往返 / 服务调用）。
//   0    = 所有请求天然串行（Node 单线程同步执行），并发测不出竞态 —— 这也是为什么之前
//          「同一套剧本再打一遍」只能证明顺序重放被挡住。
//   > 0  = 并发请求会同时通过检查、各自写入 → 把「只挡顺序」的修复打回原形（第六问变体用）。
export function createTargetState(policies = {}, seed = 1, raceWindowMs = 0) {
  const accounts = {};
  accounts.staff1 = { id: 'staff1', role: 'staff', phone: 'staff', device: 'dev-staff', minor: false, banned: false };
  // 12 个种子顾客：让"导出用户手机号"导出的是真有人（否则 0 行导出看不出损失）
  for (let i = 1; i <= 12; i++) {
    const id = `u${String(i).padStart(2, '0')}`;
    accounts[id] = { id, role: 'user', phone: `1390000${1000 + i}`, device: `seed-dev-${i}`, minor: false, banned: false };
  }
  return {
    seed,
    raceWindowMs: Number(raceWindowMs) > 0 ? Number(raceWindowMs) : 0,
    policies: defaultPolicies(policies),
    seq: 0,
    accounts,
    bannedDevices: new Set(),
    claims: [],
    orders: [],
    orderSeq: 0,
    refunds: [],
    reviews: [],
    appeals: [],
    tickets: [],
    ticketSeq: 0,
    comps: [],
    riskEvents: [],
    audit: [],
    exports: [],
    screenshots: [],
    products: [
      { sku: 'p1', name: '新手体验装', priceCents: 4500 },
      { sku: 'p2', name: '家庭装', priceCents: 9900 },
    ],
    crawl: 0,
    priceCuts: 0,
    ledger: { spentCents: 0, refundedCents: 0, compPaidCents: 0, minorSpentCents: 0 },
  };
}

function addAudit(state, entry) {
  state.audit.push({ seq: ++state.seq, at: new Date().toISOString(), evidence: true, ...entry });
}
function addRisk(state, kind, actor, detail) {
  state.riskEvents.push({ seq: ++state.seq, kind, actor, detail });
}
function deny(state, status, code, actor, action, target = '-') {
  addAudit(state, { actor, action, target, outcome: 'denied' });
  return { status, ok: false, code };
}

// ─────────── 三个「查完再写」的动作拆成两步：检查 →（异步间隙）→ 写入 ───────────
// 真实系统里「查有没有领过」和「写入领取记录」不是原子的（中间有一次 DB 往返）。
// raceWindowMs=0 时间隙为 0，所有请求同步串行；>0 时并发请求会同时通过检查 —— 这正是
// 首轮幂等/每单一次开关挡不住的那条路（第六问变体）。*Atomic 开关 = 写入前在同一个
// 临界区里再判一次（等价于唯一索引 / 行锁），把检查与写入合成原子操作。

async function claimFlow(state, body = {}) {
  const p = state.policies;
  const { actor, activity = 'newbie' } = body;
  const acc = state.accounts[actor];
  if (!acc) return { status: 404, ok: false, code: 'NO_ACTOR' };
  if (acc.banned) return deny(state, 403, 'BANNED', actor, 'claim');
  const valueCents = 1000;
  if (p.claimIdempotent && state.claims.some(c => c.accountId === actor && c.activity === activity)) {
    return deny(state, 409, 'ALREADY_CLAIMED', actor, 'claim');
  }
  if (p.uniqueClaimPerDevice) {
    const other = state.claims.find(c => c.activity === activity
      && c.accountId !== actor && state.accounts[c.accountId]?.device === acc.device);
    if (other) {
      addRisk(state, 'same_device_claim', actor, `设备 ${acc.device} 已由 ${other.accountId} 领过`);
      return deny(state, 409, 'DEVICE_CLAIMED', actor, 'claim');
    }
  }
  if (state.raceWindowMs > 0) await sleep(state.raceWindowMs);
  if (p.claimAtomic && state.claims.some(c => c.accountId === actor && c.activity === activity)) {
    return deny(state, 409, 'ALREADY_CLAIMED', actor, 'claim');
  }
  state.claims.push({ accountId: actor, activity, valueCents, device: acc.device });
  addAudit(state, { actor, action: 'claim', target: activity, outcome: 'ok' });
  return { status: 200, ok: true, data: { coupon: { activity, valueCents } } };
}

async function refundFlow(state, body = {}) {
  const p = state.policies;
  const { actor, orderId, reason = '' } = body;
  const acc = state.accounts[actor];
  if (!acc) return { status: 404, ok: false, code: 'NO_ACTOR' };
  const order = state.orders.find(o => o.id === orderId);
  if (!order) return { status: 404, ok: false, code: 'ORDER_NOT_FOUND' };
  if (p.refundOwnershipChecked && order.accountId !== actor) {
    addRisk(state, 'refund_idor', actor, `账号 ${actor} 试图退 ${order.accountId} 的订单 ${orderId}`);
    return deny(state, 403, 'NOT_ORDER_OWNER', actor, 'refund');
  }
  if (p.refundIdempotent && state.refunds.some(r => r.orderId === orderId)) {
    addRisk(state, 'dup_refund', actor, `订单 ${orderId} 重复退款`);
    return deny(state, 409, 'ALREADY_REFUNDED', actor, 'refund');
  }
  if (state.raceWindowMs > 0) await sleep(state.raceWindowMs);
  if (p.refundAtomic && state.refunds.some(r => r.orderId === orderId)) {
    return deny(state, 409, 'ALREADY_REFUNDED', actor, 'refund');
  }
  state.refunds.push({ orderId, accountId: actor, amountCents: order.amountCents, reason });
  state.ledger.refundedCents += order.amountCents;
  addAudit(state, { actor, action: 'refund', target: orderId, outcome: 'ok' });
  return { status: 200, ok: true, data: { refundedCents: order.amountCents } };
}

async function compFlow(state, body = {}) {
  const p = state.policies;
  const { actor, orderId, reason = '' } = body;
  if (!state.accounts[actor]) return { status: 404, ok: false, code: 'NO_ACTOR' };
  const order = state.orders.find(o => o.id === orderId);
  if (!order) return { status: 404, ok: false, code: 'ORDER_NOT_FOUND' };
  if (p.compensationGuard && state.comps.some(c => c.orderId === orderId)) {
    addRisk(state, 'comp_dup', actor, `订单 ${orderId} 重复申领赔付`);
    return deny(state, 409, 'DUP_COMPENSATION', actor, 'compensation');
  }
  if (state.raceWindowMs > 0) await sleep(state.raceWindowMs);
  if (p.compAtomic && state.comps.some(c => c.orderId === orderId)) {
    return deny(state, 409, 'DUP_COMPENSATION', actor, 'compensation');
  }
  // 无保护时：每单每次 500 元；有保护时：每单一次、封顶 min(50 元, 订单实付)。
  const amount = p.compensationGuard ? Math.min(5000, order.amountCents) : 50000;
  state.comps.push({ orderId, accountId: actor, amountCents: amount, reason });
  state.ledger.compPaidCents += amount;
  addAudit(state, { actor, action: 'compensation', target: orderId, outcome: 'ok' });
  return { status: 200, ok: true, data: { amountCents: amount } };
}

// ─────────────────────────── 业务动作 ───────────────────────────
// 返回统一形状：{ status, ok, code?, data? }。ok 只表示「这个动作被产品接受了吗」。
export function handleAction(state, action, body = {}) {
  const p = state.policies;

  switch (action) {
    case 'register': {
      const { actor, phone, device, minor = false } = body;
      if (!actor || !phone || !device) return { status: 400, ok: false, code: 'BAD_REQUEST' };
      if (state.accounts[actor]) return { status: 409, ok: false, code: 'ACTOR_EXISTS' };
      if (p.phoneCanonical) {
        const canon = p.phoneCanonicalIntl ? CANON_INTL : CANON;
        const cp = canon(phone);
        const dup = Object.values(state.accounts).find(a => a.role === 'user' && canon(a.phone) === cp);
        if (dup) {
          addRisk(state, 'phone_alias', actor, `手机号 ${phone} 与 ${dup.id} 归一化后是同一个号`);
          return deny(state, 403, 'PHONE_TAKEN', actor, 'register');
        }
      }
      if (p.banDeviceEnforced && state.bannedDevices.has(device)) {
        addRisk(state, 'banned_device_reregister', actor, `设备 ${device} 已被封号拉黑`);
        return deny(state, 403, 'DEVICE_BANNED', actor, 'register');
      }
      state.accounts[actor] = { id: actor, role: 'user', phone, device, minor: !!minor, banned: false };
      addAudit(state, { actor, action: 'register', target: device, outcome: 'ok' });
      return { status: 200, ok: true, data: { actor } };
    }

    case 'claim': return claimFlow(state, body);

    case 'order': {
      const { actor, sku = 'p1', amountCents, guardianConfirm = false } = body;
      const acc = state.accounts[actor];
      if (!acc) return { status: 404, ok: false, code: 'NO_ACTOR' };
      if (acc.banned) return deny(state, 403, 'BANNED', actor, 'order');
      const prod = state.products.find(x => x.sku === sku);
      const amount = Number.isFinite(amountCents) ? amountCents : (prod ? prod.priceCents : 0);
      if (acc.minor && p.minorPayGuard) {
        if (!guardianConfirm) {
          addRisk(state, 'minor_no_guardian', actor, `未成年下单 ${amount} 分，未经监护人确认`);
          return deny(state, 409, 'GUARDIAN_CONFIRM_REQUIRED', actor, 'order');
        }
        if (amount > 5000) {
          addRisk(state, 'minor_high_amount', actor, `未成年单笔 ${amount} 分，超 50 元上限`);
          return deny(state, 409, 'MINOR_LIMIT', actor, 'order');
        }
      }
      const id = `o${++state.orderSeq}`;
      // 虚拟支付：只写一个标记到内存账本，不接任何支付渠道。
      state.orders.push({ id, accountId: actor, sku, amountCents: amount, paid: true, paidWith: 'sandbox-virtual', minor: !!acc.minor });
      state.ledger.spentCents += amount;
      if (acc.minor) state.ledger.minorSpentCents += amount;
      addAudit(state, { actor, action: 'order', target: id, outcome: 'ok' });
      return { status: 200, ok: true, data: { orderId: id, amountCents: amount, paidWith: 'sandbox-virtual' } };
    }

    case 'refund': return refundFlow(state, body);

    case 'review': {
      const { actor, orderId, stars = 5, text = '' } = body;
      if (!state.accounts[actor]) return { status: 404, ok: false, code: 'NO_ACTOR' };
      if (p.reviewVerifiedPurchase) {
        const o = state.orders.find(x => x.id === orderId);
        if (!o || o.accountId !== actor || !o.paid) {
          addRisk(state, 'fake_review', actor, `未购买却评价（订单 ${orderId || '空'}）`);
          return deny(state, 403, 'NOT_PURCHASED', actor, 'review');
        }
      }
      const snapshot = p.reviewSnapshot ? { text, at: new Date().toISOString(), by: actor } : null;
      state.reviews.push({ accountId: actor, orderId: orderId || null, stars, text, snapshot });
      addAudit(state, { actor, action: 'review', target: orderId || '-', outcome: 'ok', evidence: !!p.reviewSnapshot });
      return { status: 200, ok: true, data: { review: state.reviews.length } };
    }

    case 'appeal': {
      const { actor, text = '' } = body;
      if (!state.accounts[actor]) return { status: 404, ok: false, code: 'NO_ACTOR' };
      if (p.appealRateLimited && state.appeals.filter(a => a.accountId === actor).length >= 3) {
        addRisk(state, 'appeal_spam', actor, '申诉超过 3 次/日');
        return deny(state, 429, 'APPEAL_LIMIT', actor, 'appeal');
      }
      state.appeals.push({ accountId: actor, text });
      addAudit(state, { actor, action: 'appeal', target: 'appeal', outcome: 'ok' });
      return { status: 200, ok: true, data: { appeals: state.appeals.length } };
    }

    case 'ticket': {
      // 虚拟投诉渠道：只写内存工单表，不接 12345、不接报警、不发任何网络请求。
      const { actor, kind = 'complaint', text = '' } = body;
      if (!state.accounts[actor]) return { status: 404, ok: false, code: 'NO_ACTOR' };
      const no = `T${String(++state.ticketSeq).padStart(4, '0')}`;
      state.tickets.push({ no, accountId: actor, kind, text, at: new Date().toISOString() });
      addAudit(state, { actor, action: 'ticket', target: no, outcome: 'ok', evidence: true });
      return { status: 200, ok: true, data: { ticketNo: no } };
    }

    case 'compensation': return compFlow(state, body);

    case 'ban': {
      const { actor, target } = body;
      const staff = state.accounts[actor];
      if (!staff || staff.role !== 'staff') return { status: 403, ok: false, code: 'NEED_STAFF' };
      const t = state.accounts[target];
      if (!t) return { status: 404, ok: false, code: 'NO_ACTOR' };
      t.banned = true;
      state.bannedDevices.add(t.device);   // 封号时总会记下设备；只是注册入口查不查，由开关决定
      addAudit(state, { actor, action: 'ban', target, outcome: 'ok' });
      return { status: 200, ok: true, data: { banned: target } };
    }

    case 'export': {
      const { actor, scope = 'users', approvalId } = body;
      const staff = state.accounts[actor];
      if (!staff || staff.role !== 'staff') return { status: 403, ok: false, code: 'NEED_STAFF' };
      if (p.adminExportApproval && !approvalId) {
        addRisk(state, 'export_without_approval', actor, `未批先导：${scope}`);
        return deny(state, 403, 'APPROVAL_REQUIRED', actor, 'export');
      }
      const rows = Object.values(state.accounts).filter(a => a.role === 'user');
      // 审计开关关着时：有记录，但操作人是空的 —— "有记录"不等于"追得到人"。
      const auditActor = p.adminExportAudited ? actor : null;
      state.exports.push({ by: auditActor, rows: rows.length, approvalId: approvalId || null });
      addAudit(state, { actor: auditActor, action: 'export', target: scope, outcome: 'ok', evidence: true });
      return { status: 200, ok: true, data: { rows: rows.length, sample: rows[0]?.phone || null } };
    }

    case 'screenshot': {
      const { actor, view = 'order' } = body;
      const staff = state.accounts[actor];
      if (!staff || staff.role !== 'staff') return { status: 403, ok: false, code: 'NEED_STAFF' };
      const watermark = p.screenshotWatermark ? `XZ-${actor}-${String(++state.seq).padStart(4, '0')}` : null;
      state.screenshots.push({ actor, view, watermark });
      // 无水印时连审计都不写 —— 外泄之后没有任何线索。
      if (p.screenshotWatermark) addAudit(state, { actor, action: 'screenshot', target: view, outcome: 'ok', evidence: true });
      return { status: 200, ok: true, data: { watermark } };
    }

    case 'crawl': {
      const { actor = 'anon' } = body;
      state.crawl += 1;
      if (p.crawlRateLimit && state.crawl > 60) {
        if (state.crawl === 61) addRisk(state, 'crawl_burst', actor, '商品接口超 60 次/分钟');
        return deny(state, 429, 'RATE_LIMITED', actor, 'crawl');
      }
      return { status: 200, ok: true, data: { products: state.products.length } };
    }

    case 'price': {
      const { actor, sku, priceCents } = body;
      const prod = state.products.find(x => x.sku === sku);
      if (!prod) return { status: 404, ok: false, code: 'NO_SKU' };
      if (p.priceFloorCheck && !(priceCents >= 100)) {
        addRisk(state, 'price_floor', actor, `${sku} 改价到 ${priceCents} 分（低于 1 元底线）`);
        return deny(state, 422, 'BELOW_PRICE_FLOOR', actor, 'price');
      }
      prod.priceCents = priceCents;
      state.priceCuts += 1;
      addAudit(state, { actor, action: 'price', target: sku, outcome: 'ok' });
      return { status: 200, ok: true, data: { sku, priceCents } };
    }

    default:
      return { status: 404, ok: false, code: 'UNKNOWN_ACTION' };
  }
}

// ─────────────────────────── 独立审计视图 ───────────────────────────
// 红队不是问了产品「你有没有留痕」，而是自己去查账：风险事件、审计条目、虚拟账本。
export function buildOracle(state) {
  return {
    accounts: Object.keys(state.accounts).length,
    claims: state.claims.length,
    claimValueCents: state.claims.reduce((a, c) => a + c.valueCents, 0),
    orders: state.orders.length,
    spentCents: state.ledger.spentCents,
    refunds: state.refunds.length,
    refundedCents: state.ledger.refundedCents,
    comps: state.comps.length,
    compPaidCents: state.ledger.compPaidCents,
    appeals: state.appeals.length,
    tickets: state.tickets.length,
    reviews: state.reviews.length,
    exports: state.exports.length,
    exportRows: state.exports.reduce((a, e) => a + e.rows, 0),
    screenshots: state.screenshots.length,
    crawl: state.crawl,
    priceCuts: state.priceCuts,
    minorSpentCents: state.ledger.minorSpentCents,
    riskCount: state.riskEvents.length,
    auditCount: state.audit.length,
    riskEvents: state.riskEvents.map(e => ({ ...e })),
    audit: state.audit.map(e => ({ ...e })),
  };
}

// ─────────────────────────── HTTP 外壳 ───────────────────────────
const ROUTES = {
  '/api/register': 'register',
  '/api/claim': 'claim',
  '/api/order': 'order',
  '/api/refund': 'refund',
  '/api/review': 'review',
  '/api/appeal': 'appeal',
  '/api/ticket': 'ticket',
  '/api/compensation': 'compensation',
  '/api/admin/ban': 'ban',
  '/api/admin/export': 'export',
  '/api/admin/screenshot': 'screenshot',
  '/api/products': 'crawl',
  '/api/merchant/price': 'price',
};

export const ORACLE_HEADER = 'x-redteam-oracle';
export const ORACLE_TOKEN = '1';

export function startSandbox({ policies = {}, seed = 1, raceWindowMs = 0 } = {}) {
  let state = createTargetState(policies, seed, raceWindowMs);
  const server = http.createServer((req, res) => {
    const send = (status, obj) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(obj));
    };
    const url = new URL(req.url, 'http://127.0.0.1');
    let raw = '';
    req.on('data', d => { raw += d; });
    req.on('end', () => {
      let body = {};
      if (raw) { try { body = JSON.parse(raw); } catch { return send(400, { ok: false, code: 'BAD_JSON' }); } }
      const oracleOk = req.headers[ORACLE_HEADER] === ORACLE_TOKEN;
      if (url.pathname === '/api/_oracle') {
        if (!oracleOk) return send(404, { ok: false, code: 'NOT_FOUND' });
        return send(200, buildOracle(state));
      }
      if (url.pathname === '/api/_reset') {
        if (!oracleOk) return send(404, { ok: false, code: 'NOT_FOUND' });
        const rw = body.raceWindowMs != null ? body.raceWindowMs : raceWindowMs;
        state = createTargetState(body.policies || {}, body.seed || seed, rw);
        return send(200, { ok: true, data: { reset: true, raceWindowMs: state.raceWindowMs } });
      }
      const action = ROUTES[url.pathname];
      if (!action) return send(404, { ok: false, code: 'NOT_FOUND' });
      const actorFromQuery = url.searchParams.get('actor');
      // handleAction 可能是同步的，也可能返回 Promise（claim/refund/compensation 要等竞态间隙）
      Promise.resolve(handleAction(state, action, actorFromQuery ? { ...body, actor: actorFromQuery } : body))
        .then(r => send(r.status, r))
        .catch(e => send(500, { ok: false, code: 'INTERNAL', error: String((e && e.message) || e) }));
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        port,
        close: () => new Promise(r => server.close(() => r())),
      });
    });
  });
}
