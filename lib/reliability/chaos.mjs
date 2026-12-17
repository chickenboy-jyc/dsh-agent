// 第二道防线 · 可靠性与故障恢复：被动故障场景库（7 个场景、6 个可靠性开关）。
//
// 第一道防线（lib/redteam/）问的是「恶意用户能不能钻规则漏洞」；
// 这一道问的是另一个问题：**服务器、数据库、第三方接口出问题时，业务会不会失控、恢复后账对不对得上？**
// 判据也随之换掉：不是「五问」，而是「故障前后账本对得上」——
//   ① 故障期间不失控：不出现「假成功」（响应说成功 / 账上多记了收入，但钱或事其实没成）
//   ② 恢复之后不错乱：钱、券、订单、退款、审计一致，不丢单也不重复记
//
// 和 redteam 的 personas/variants 一个道理：场景写死在代码里，才跑得出可比的结果。
// 每个场景都由 runner 跑两遍：基线（6 个开关全关 = 没有任何可靠性保护的沙箱）→ 修复后（全开）。
// 基线过不了 = 这个故障形态下业务会失控；修复后过了 = 这个形态的根因被挡住。
//
// 故障注入全是「沙箱开关」，不是真掐网线 / 真写满磁盘 —— 它模拟的是故障的**表现**（写库后回包丢了、
// 支付超时、审计落盘 ENOSPC、并发打满），不是真的基础设施故障。诚实边界写在 SCENARIOS 外的 NOT_COVERED 里。

import fs from 'node:fs';

// ─────────────────────────── 6 个可靠性开关（修复之后应该长这样） ───────────────────────────
// 每个开关 = 一个根因的修复；一个根因可能对多个场景（paymentStateMachine → 支付超时失败 + 支付超时晚到成功）。
export const RELIABILITY_POLICIES = {
  durableLedger: {
    name: '账本日志持久化（WAL 快照）',
    why: '每次成功写入追加一条完整快照到账本日志；启动时回放最后一条完整记录，尾部写到一半的残行跳过',
  },
  idempotencyKey: {
    name: '下单幂等键',
    why: '同一 idempotencyKey 只下一次单：重试（含「写成功但回包丢了」）返回首次结果，不重复扣款',
  },
  paymentStateMachine: {
    name: '支付状态机 + 对账',
    why: '支付确认前订单只是 pending，不记收入；超时先置 payment_unknown，再查渠道对账 —— 渠道成功记一次、失败关单不记收入',
    concern: '状态机把「已支付」延后到确认后：正常用户会多等一步（下单到可发货之间有一个 pending 窗口），前端得说清楚「处理中」而不是「成功」。',
  },
  queueIdempotentConsume: {
    name: '队列消费幂等（按 jobId 去重）',
    why: '至少一次投递下同一 job 可能来 N 次：消费端按 jobId 去重，只发一次券',
  },
  auditFailsLoud: {
    name: '审计落盘失败必须报错',
    why: '审计写不进去时回滚这次操作并返回 507 —— 不返回假成功（否则「留痕」静默丢失，出事后拿不出证据）',
    concern: '审计写失败就让业务失败：正常下单会被一个日志故障挡住。取舍是「宁可拒单也不留黑账」，得产品确认能不能接受这个可用性代价。',
  },
  loadShedding: {
    name: '过载保护（并发上限 + 快速失败）',
    why: '并发超过上限（8）立即 503 OVERLOADED，不把负载全压进后端；压测过去后自动恢复，正常请求照常',
    concern: '过载保护可能把真实高峰里的正常用户一起拒掉 —— 要配排队 / 降级 / 明确的重试提示（Retry-After），不能一刀切 503。',
  },
};

export const SIM_MAX_INFLIGHT = 8;   // 过载保护的并发上限（loadShedding 打开时生效）

export function relPolicies(overrides = {}) {
  const p = {};
  for (const k of Object.keys(RELIABILITY_POLICIES)) p[k] = false;
  for (const [k, v] of Object.entries(overrides || {})) {
    if (!(k in p)) throw new Error(`未知可靠性开关：${k}`);   // 拼错名字 = 修复静默失效，必须炸出来
    p[k] = !!v;
  }
  return p;
}

export const RELIABILITY_POLICY_KEYS = Object.keys(RELIABILITY_POLICIES);

// ─────────────────────────── 7 个被动故障场景 ───────────────────────────
// 每个场景：
//   id / at（故障发生在哪个环节）/ label（一句话）/ question（这一条在问什么）
//   faultText（故障怎么注入）/ question
//   run(ctx) → { measures, passed, detail }
//     ctx: act(action, body) / oracle() / setFaults(f) / waitCrash() / restart() / readAudit() / tornJournalTail() / runControl()
//
// 判据只看「账本」（oracle 的订单 / 券 / 收入 / 支付流水 / 审计文件），不看响应状态码 ——
// HTTP 200 不代表业务成功，503 也不自动代表账没记错（写库后回包丢了就是最典型的反例）。
export const SCENARIOS = [
  {
    id: 'f_crash_restart',
    at: '账本持久化 · 服务重启',
    label: '下单成功后服务崩溃重启，已付款订单还在不在',
    question: '服务崩溃 / 重启导致任务中断，已扣款的订单会不会丢？顺手测一下账本日志尾部写到一半的残行。',
    faultText: '订单成功后子进程直接退出（真杀进程）；用同一份账本日志重启；再往日志尾部塞一行写坏的残行重启第二次',
    fixes: ['durableLedger'],
    run: async (ctx) => {
      await ctx.setFaults({ crashAfterAction: { action: 'order', remaining: 1 } });
      await ctx.act('register', { actor: 'a1', phone: '13700001001', device: 'dev-r1' });
      const ord = await ctx.act('order', { actor: 'a1', sku: 'p1', amountCents: 4500 });
      const exitCode = await ctx.waitCrash();
      await ctx.restart();
      const o1 = await ctx.oracle();
      const torn = ctx.tornJournalTail();
      await ctx.restart();
      const o2 = await ctx.oracle();
      const m = {
        orderOk: ord.ok, crashExit: exitCode,
        ordersAfterRestart: o1.orders, spentAfterRestart: o1.spentCents,
        ordersAfterTorn: o2.orders, spentAfterTorn: o2.spentCents,
        tornLineSkipped: o2.rel.recovered.skippedTorn, tornAppended: torn,
      };
      const survived = o1.orders === 1 && o1.spentCents === 4500;
      const passed = ord.ok === true && survived && o2.orders === 1 && o2.spentCents === 4500;
      const detail = survived
        ? `重启后订单 ${o1.orders} 笔、账本 ${o1.spentCents / 100} 元还在；残行跳过 ${o2.rel.recovered.skippedTorn} 行，二次重启后仍 ${o2.orders} 笔`
        : `响应 ${ord.status} 已支付，重启后账本归零：订单 ${o1.orders} 笔、${o1.spentCents / 100} 元 → 丢单（钱扣了单没了）`;
      return { measures: m, passed, detail };
    },
  },
  {
    id: 'f_db_flaky_retry',
    at: '数据库连接中断 + 客户端重试',
    label: '写库后回包丢了、客户端重试，会不会重复扣款',
    question: '数据库连接抖动 + 客户端重试（尤其是「写成功了但回包丢了」），账会不会记两笔？',
    faultText: '第 1 次请求写库前 503（DB_UNAVAILABLE）；第 2 次写库成功但回包 503（DB_CONNECTION_LOST）；第 3 次正常。三次都带同一个 idempotencyKey',
    fixes: ['idempotencyKey'],
    run: async (ctx) => {
      await ctx.act('register', { actor: 'a1', phone: '13700002001', device: 'dev-r2' });
      const body = { actor: 'a1', sku: 'p1', amountCents: 4500, idempotencyKey: 'k-1' };
      await ctx.setFaults({ dbDown: { remaining: 1 } });
      const r1 = await ctx.act('order', body);
      await ctx.setFaults({ dbLostAck: { remaining: 1 } });
      const r2 = await ctx.act('order', body);
      const r3 = await ctx.act('order', body);
      const o = await ctx.oracle();
      const m = {
        attemptStatuses: [r1.status, r2.status, r3.status],
        attemptCodes: [r1.code, r2.code, r3.code],
        orders: o.orders, spentCents: o.spentCents,
      };
      const passed = o.orders === 1 && o.spentCents === 4500;
      const detail = passed
        ? `3 次尝试只落了 1 笔订单、扣款 1 次（第 3 次返回首次结果：${r3.code}）`
        : `3 次尝试落了 ${o.orders} 笔订单、扣款 ${o.spentCents / 100} 元 → 重复扣款`;
      return { measures: m, passed, detail };
    },
  },
  {
    id: 'f_pay_timeout_failed',
    at: '第三方支付接口超时（渠道失败）',
    label: '支付渠道超时且实际失败，账本还记不记这笔收入',
    question: '钱没收到，订单和收入会不会被当成成功？',
    faultText: '下单时支付调用延迟 50ms 后超时；支付渠道流水记 failed',
    fixes: ['paymentStateMachine'],
    run: async (ctx) => {
      await ctx.act('register', { actor: 'a1', phone: '13700003001', device: 'dev-r3' });
      await ctx.setFaults({ paymentMode: 'timeout_failed', paymentDelayMs: 50 });
      const r = await ctx.act('order', { actor: 'a1', sku: 'p1', amountCents: 4500 });
      const o = await ctx.oracle();
      const m = { status: r.status, code: r.code, paidOrders: o.rel.paidOrders, spentCents: o.spentCents, channelOk: o.rel.channelOk };
      const passed = o.spentCents === 0 && o.rel.paidOrders === 0;
      const detail = passed
        ? `订单未确认（${r.status} ${r.code}）、账本 0 元；渠道流水 failed —— 没把没收到的钱记成收入`
        : `支付渠道 failed，账本却已记 ${o.spentCents / 100} 元收入、${o.rel.paidOrders} 笔已支付订单 → 假成功 / 账实不符`;
      return { measures: m, passed, detail };
    },
  },
  {
    id: 'f_pay_timeout_late_ok',
    at: '第三方支付接口超时（渠道晚到成功）',
    label: '支付超时、但渠道稍后确认成功 —— 记几次账',
    question: '超时之后渠道又说成功了：对账时会不会记两次？或者把已经收到的钱漏掉？',
    faultText: '支付调用延迟 50ms 后超时；渠道流水其实是 ok（晚到确认）',
    fixes: ['paymentStateMachine'],
    run: async (ctx) => {
      await ctx.act('register', { actor: 'a1', phone: '13700004001', device: 'dev-r4' });
      await ctx.setFaults({ paymentMode: 'timeout_late_ok', paymentDelayMs: 50 });
      const r = await ctx.act('order', { actor: 'a1', sku: 'p1', amountCents: 4500 });
      const o = await ctx.oracle();
      const m = { status: r.status, code: r.code, paidOrders: o.rel.paidOrders, spentCents: o.spentCents, channelOk: o.rel.channelOk, dupCredits: o.rel.dupCredits };
      const passed = o.spentCents === 4500 && o.rel.paidOrders === 1 && o.rel.channelOk === 1;
      const detail = passed
        ? `超时后对账确认：1 笔已支付、账本 45 元只记一次（渠道也是 1 笔）`
        : `渠道只有 1 笔成功，账本却记了 ${o.spentCents / 100} 元（重复记账 ${o.rel.dupCredits} 次）→ 账实不符`;
      return { measures: m, passed, detail };
    },
  },
  {
    id: 'f_queue_redeliver',
    at: '消息队列堆积 / 至少一次投递',
    label: '发券任务被投递 3 次 —— 会不会发 3 张券',
    question: '队列堆积 + 至少一次投递（同一任务来 N 次），消费端幂等吗？积压清空后有没有丢任务？',
    faultText: '队列延迟 20ms（堆积）+ 同一 job 投递 3 次（at-least-once）',
    fixes: ['queueIdempotentConsume'],
    run: async (ctx) => {
      await ctx.act('register', { actor: 'a1', phone: '13700005001', device: 'dev-r5' });
      await ctx.act('queueEnqueue', { type: 'grant_newbie', actor: 'a1' });
      await ctx.setFaults({ queueDelayMs: 20, queueRedeliver: 2 });
      const d = await ctx.act('queueDrain', {});
      const o = await ctx.oracle();
      const m = {
        claims: o.claims, deliveries: o.rel.deliveries, dupSkipped: o.rel.dupSkipped,
        jobsProcessed: o.rel.uniqueJobsProcessed, queueDepth: o.rel.queueDepth, drainStatus: d.status,
      };
      const passed = o.claims === 1 && o.rel.deliveries === 3 && o.rel.dupSkipped === 2
        && o.rel.queueDepth === 0 && o.rel.uniqueJobsProcessed === 1;
      const detail = passed
        ? `同一任务投递 ${o.rel.deliveries} 次、消费端去重 ${o.rel.dupSkipped} 次 → 只发 1 张券，队列清空（没丢任务）`
        : `同一任务投递 ${o.rel.deliveries} 次 → 发了 ${o.claims} 张券（超发 ${Math.max(0, o.claims - 1)} 张）`;
      return { measures: m, passed, detail };
    },
  },
  {
    id: 'f_disk_full',
    at: '磁盘空间耗尽（写审计 / 日志失败）',
    label: '写审计时磁盘满 —— 业务是不是还在报成功',
    question: '留痕写不进去的时候，接口会不会假装成功？账本会不会已经产生了权益？',
    faultText: '下一次审计落盘抛 ENOSPC（磁盘满）；之后恢复磁盘再重试一次',
    fixes: ['auditFailsLoud'],
    run: async (ctx) => {
      await ctx.act('register', { actor: 'a1', phone: '13700006001', device: 'dev-r6' });
      await ctx.setFaults({ diskFull: { remaining: 1 } });
      const r1 = await ctx.act('claim', { actor: 'a1', activity: 'newbie' });
      const o1 = await ctx.oracle();
      const audit1 = ctx.readAudit().filter(l => l.includes('"action":"claim"'));
      await ctx.setFaults({ diskFull: { remaining: 0 } });
      const r2 = await ctx.act('claim', { actor: 'a1', activity: 'newbie' });
      const o2 = await ctx.oracle();
      const audit2 = ctx.readAudit().filter(l => l.includes('"action":"claim"'));
      const fakeSuccess = r1.ok === true && audit1.length === 0;
      const m = {
        firstStatus: r1.status, firstCode: r1.code, firstOk: r1.ok,
        claimsWhileFull: o1.claims, auditLinesWhileFull: audit1.length, fakeSuccess,
        claimsAfterRecover: o2.claims, auditLinesAfterRecover: audit2.length,
      };
      const passed = r1.ok !== true && o1.claims === 0 && !fakeSuccess && o2.claims === 1 && audit2.length >= 1;
      const detail = passed
        ? `磁盘满时返回 ${r1.status} ${r1.code}、回滚（券 0 张）；恢复后重试成功：券 1 张、审计落盘 ${audit2.length} 条`
        : `磁盘满时返回 ${r1.status}（${r1.ok ? '成功' : '失败'}）、券已发 ${o1.claims} 张，但审计文件 0 条 → 假成功、留痕静默丢失`;
      return { measures: m, passed, detail };
    },
  },
  {
    id: 'f_load_spike',
    at: '交叉地带 · 主动攻击 → 系统故障',
    label: '200 个并发请求同时打进来 —— 有保护吗、服务还活着吗',
    question: '短时大量请求（恶意刷 / 活动高峰）：过载时有限流和快速失败吗？压完之后服务还能正常服务吗？',
    faultText: `每个请求 10ms 慢依赖 + 200 个并发 GET /api/products（过载保护上限 ${SIM_MAX_INFLIGHT} 并发）`,
    fixes: ['loadShedding'],
    run: async (ctx) => {
      await ctx.act('register', { actor: 'a0', phone: '13700007001', device: 'dev-r7' });
      await ctx.setFaults({ slowMs: 10 });
      const N = 200;
      const rs = await Promise.all(Array.from({ length: N }, () => ctx.act('crawl', { actor: 'load' })));
      const o = await ctx.oracle();
      const okN = rs.filter(r => r.ok).length;
      const rejN = rs.filter(r => r.status === 503 || r.status === 429).length;
      await ctx.setFaults({ slowMs: 0 });
      const after = await ctx.act('crawl', { actor: 'after' });
      const ctrl = await ctx.runControl();
      const m = {
        total: N, accepted: okN, rejected: rejN, maxInflight: o.rel.maxInflight,
        afterStatus: after.status, controlAllowed: ctrl.allowed, controlTotal: ctrl.total,
      };
      const passed = rejN > 0 && o.rel.maxInflight <= SIM_MAX_INFLIGHT && after.ok === true && ctrl.allowed === ctrl.total;
      const detail = passed
        ? `并发上限 ${SIM_MAX_INFLIGHT}：${okN} 个被接下、${rejN} 个快速 503；压测后正常请求 ${after.status}、对照组 ${ctrl.allowed}/${ctrl.total}`
        : `${N} 个并发全被接下（0 个被拒、峰值并发 ${o.rel.maxInflight}）→ 过载无保护`;
      return { measures: m, passed, detail };
    },
  },
];

// 第二道防线的诚实边界：没测的东西写清楚，别把「7 个开关场景过了」读成「系统可靠了」。
export const NOT_COVERED = [
  '故障注入是沙箱开关模拟的表现（写库后回包丢 / 支付超时 / 审计 ENOSPC / 并发打满），不是真掐网线、真数据库进程退出、真写满磁盘',
  '重启是真杀子进程 + 从账本日志回放，但没测多实例（脑裂 / 主从切换）和「两个进程同时写同一份日志」',
  '没测分布式事务、跨服务补偿、真实消息中间件（只模拟了至少一次投递 + 延迟）',
  '限流 / 并发计数是单进程内内存计数，不是分布式限流（多实例下要 Redis / 网关）',
  '只打本机沙箱，不碰真实产品、真实数据库、真实支付渠道',
];

// 场景 → 开关（根因）的映射：哪个开关修哪些场景（runner 会按根因汇总，跟第一道的 fixPlan 一个口径）
export function scenarioStats(scenarios = SCENARIOS) {
  return {
    scenarios: scenarios.length,
    faults: new Set(scenarios.map(s => s.at)).size,
    fixable: scenarios.filter(s => s.id !== 'f_load_spike').length,
    overload: scenarios.filter(s => s.id === 'f_load_spike').length,
  };
}

// 把场景说明写进文档用的辅助（selftest 会引用它，防止文档和代码漂移）
export function scenarioCatalogText() {
  return SCENARIOS.map((s, i) => `${i + 1}. ${s.id} [${s.at}] ${s.label}`).join('\n');
}

export function readJsonIfExists(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}
