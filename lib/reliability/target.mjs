// 第二道防线的被测产品（可靠性沙箱）：还是那个「活动电商」，但换个角度被打 ——
// 不是「恶意用户钻规则漏洞」，而是「跑着跑着基础设施出问题了」。
//
// 它和第一道防线（lib/redteam/sandbox.mjs）**共用同一套业务动作**（handleAction / buildOracle），
// 只是外面多裹了一层：
//   · 故障注入（faults）：dbDown / dbLostAck / paymentMode / queueRedeliver / diskFull / slowMs / crashAfterAction
//   · 6 个可靠性开关（policies）：见 chaos.mjs —— 全关=基线，全开=修复后
//   · 账本日志（ledger.journal，WAL 快照）+ 审计落盘（audit.ndjson），都在临时目录里，只写本机
//   · 崩溃 = 真退出（child.mjs 里 process.exit）—— 进程没了，内存态就真的没了
//
// 规矩同第一道：只监听 127.0.0.1；不对外发请求；虚拟数据 / 虚拟支付，不接任何真实渠道。
// 审计视图 /api/_oracle、故障开关 /api/_faults 都要带独立探针头（x-redteam-oracle: 1）——产品不主动交代，得去查账。

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createTargetState, handleAction, buildOracle, ORACLE_HEADER, ORACLE_TOKEN } from '../redteam/sandbox.mjs';
import { RELIABILITY_POLICIES, relPolicies, SIM_MAX_INFLIGHT } from './chaos.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const REL_ROUTES = {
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
  '/api/queue/enqueue': 'queueEnqueue',
  '/api/queue/drain': 'queueDrain',
};

// ─────────────────────────── 状态 ───────────────────────────
function freshRel() {
  return {
    payments: [],          // 支付渠道流水（虚拟）：{orderId, amountCents, status: ok|failed}
    queue: [],             // 异步任务队列（内存）：{id, type, actor}
    jobSeq: 0,
    processedJobs: [],     // 消费端已处理的 jobId（幂等消费用）
    deliveries: 0,         // 投递次数
    dupSkipped: 0,         // 被去重掉的重复投递次数
    idem: {},              // idempotencyKey → 首次下单结果
    auditLost: 0,          // 没落盘成功的审计条数
    auditPersisted: 0,     // 已落盘的审计条数
    fakeSuccessWithoutAudit: 0,   // 「响应成功但留痕没落盘」的次数（假成功计数）
    dupCredits: 0,         // 重复记账次数（账本多记的收入笔数）
    inflight: 0,
    maxInflight: 0,
    rejected: 0,
    recovered: { fromJournal: false, skippedTorn: 0, journalLines: 0 },
  };
}

function freshState(policies, seed) {
  const st = createTargetState({}, seed, 0);     // 第一道的 20 个业务开关全关：这一道不测规则漏洞
  st.policies = { ...st.policies, ...policies };
  st.rel = freshRel();
  return st;
}

function pushAudit(state, entry) {
  state.audit.push({ seq: ++state.seq, at: new Date().toISOString(), evidence: true, ...entry });
}

// ─────────────────────────── 账本日志（WAL 快照） ───────────────────────────
const serialize = (state) => {
  const { bannedDevices, ...rest } = state;
  return JSON.stringify({ t: 'snap', seq: state.seq, state: { ...rest, bannedDevices: [...bannedDevices] } });
};
function deserialize(raw, policies) {
  const st = { ...raw, bannedDevices: new Set(raw.bannedDevices || []) };
  st.policies = { ...st.policies, ...policies };   // 开关以本次运行为准（日志里存的是上次的）
  st.rel = { ...freshRel(), ...(st.rel || {}), inflight: 0 };
  return st;
}
// 从后往前找最后一条完整快照；它之后解析不了的行 = 「写到一半」的残行，跳过（不崩、回到上一个完整状态）
function loadJournal(file) {
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(l => l.trim().length);
  let state = null;
  let skippedTorn = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const o = JSON.parse(lines[i]);
      if (o && o.t === 'snap' && o.state) { state = o.state; break; }
      skippedTorn += 1;
    } catch { skippedTorn += 1; }
  }
  return { state, skippedTorn, lines: lines.length };
}

// ─────────────────────────── 支付渠道（虚拟） ───────────────────────────
// 正常：ok。timeout_failed：响应超时、渠道实际失败。timeout_late_ok：响应超时、渠道其实成功了（晚到确认）。
async function callPayment(state, faults, { orderId, amountCents }) {
  const mode = faults.paymentMode || 'ok';
  const delay = Number(faults.paymentDelayMs) > 0 ? Number(faults.paymentDelayMs) : 0;
  if (delay) await sleep(delay);
  if (mode === 'timeout_failed') {
    state.rel.payments.push({ orderId, amountCents, status: 'failed' });
    return 'timeout';
  }
  if (mode === 'timeout_late_ok') {
    state.rel.payments.push({ orderId, amountCents, status: 'ok' });
    return 'timeout';
  }
  state.rel.payments.push({ orderId, amountCents, status: 'ok' });
  return 'ok';
}
function queryPayment(state, orderId) {
  const tx = [...state.rel.payments].reverse().find(t => t.orderId === orderId);
  return tx && tx.status === 'ok' ? 'ok' : 'failed';
}
function confirmOrder(state, order) {
  order.paid = true;
  order.state = 'paid';
  state.ledger.spentCents += order.amountCents;
  if (state.accounts[order.accountId]?.minor) state.ledger.minorSpentCents += order.amountCents;
  pushAudit(state, { actor: order.accountId, action: 'order', target: order.id, outcome: 'ok' });
}
function denyAudit(state, actor, action, code) {
  pushAudit(state, { actor, action, target: '-', outcome: 'denied' });
  return { status: 403, ok: false, code };
}

// ─────────────────────────── 下单（带支付状态机 / 幂等键） ───────────────────────────
// 基线（两个开关都关）：不等支付确认，先算已支付、先记收入；渠道回调晚到再记一次（naive 不幂等）。
async function orderFlow(state, body, env) {
  const p = state.policies;
  const { actor, sku = 'p1', amountCents, idempotencyKey } = body;
  const acc = state.accounts[actor];
  if (!acc) return { status: 404, ok: false, code: 'NO_ACTOR' };
  if (acc.banned) return denyAudit(state, actor, 'order', 'BANNED');
  const prod = state.products.find(x => x.sku === sku);
  const amount = Number.isFinite(amountCents) ? amountCents : (prod ? prod.priceCents : 0);

  if (p.idempotencyKey && idempotencyKey && state.rel.idem[idempotencyKey]) {
    return { status: 200, ok: true, code: 'IDEMPOTENT_REPLAY', data: state.rel.idem[idempotencyKey] };
  }

  const id = `o${++state.orderSeq}`;
  let res;
  if (p.paymentStateMachine) {
    const order = { id, accountId: actor, sku, amountCents: amount, paid: false, state: 'pending_payment', paidWith: 'sandbox-virtual' };
    state.orders.push(order);
    const pay = await callPayment(state, env.faults, { orderId: id, amountCents: amount });
    if (pay === 'ok') confirmOrder(state, order);
    else {
      order.state = 'payment_unknown';
      const q = queryPayment(state, id);   // 对账：问渠道这一笔到底成没成
      if (q === 'ok') confirmOrder(state, order);
      else {
        order.state = 'payment_failed';
        pushAudit(state, { actor, action: 'order', target: id, outcome: 'failed_payment' });
      }
    }
    res = order.paid
      ? { status: 200, ok: true, data: { orderId: id, state: 'paid', paid: true, amountCents: amount } }
      : { status: 402, ok: false, code: 'PAYMENT_FAILED', data: { orderId: id, state: order.state, paid: false, amountCents: amount } };
  } else {
    // 基线：先把订单算成功、先记收入，再去调支付（结果不看）
    const order = { id, accountId: actor, sku, amountCents: amount, paid: true, state: 'paid', paidWith: 'sandbox-virtual' };
    state.orders.push(order);
    state.ledger.spentCents += amount;
    if (acc.minor) state.ledger.minorSpentCents += amount;
    pushAudit(state, { actor, action: 'order', target: id, outcome: 'ok' });
    const pay = await callPayment(state, env.faults, { orderId: id, amountCents: amount });
    if (pay === 'timeout') {
      // 渠道回调晚到：naive 实现不检查订单状态，直接再记一次收入
      state.ledger.spentCents += amount;
      state.rel.dupCredits += 1;
    }
    res = { status: 200, ok: true, data: { orderId: id, state: 'paid', paid: true, amountCents: amount } };
  }
  if (p.idempotencyKey && idempotencyKey) state.rel.idem[idempotencyKey] = res.data;
  return res;
}

// ─────────────────────────── 异步队列（至少一次投递） ───────────────────────────
function queueEnqueue(state, body) {
  const { type = 'grant_newbie', actor } = body;
  if (!actor || !state.accounts[actor]) return { status: 404, ok: false, code: 'NO_ACTOR' };
  const id = `j${++state.rel.jobSeq}`;
  state.rel.queue.push({ id, type, actor });
  pushAudit(state, { actor, action: 'queue', target: id, outcome: 'ok' });
  return { status: 200, ok: true, data: { jobId: id, depth: state.rel.queue.length } };
}

async function queueDrain(state, body, env) {
  const redeliver = Math.max(0, Number(env.faults.queueRedeliver) || 0);
  const delay = Math.max(0, Number(env.faults.queueDelayMs) || 0);
  const drained = [];
  while (state.rel.queue.length) {
    const job = state.rel.queue.shift();
    const times = 1 + redeliver;
    for (let i = 0; i < times; i++) {
      if (delay) await sleep(delay);
      state.rel.deliveries += 1;
      if (state.policies.queueIdempotentConsume && state.rel.processedJobs.includes(job.id)) {
        state.rel.dupSkipped += 1;
        continue;
      }
      if (job.type === 'grant_newbie') await handleAction(state, 'claim', { actor: job.actor, activity: 'newbie' });
      state.rel.processedJobs.push(job.id);
    }
    drained.push(job.id);
  }
  return { status: 200, ok: true, data: { drained: drained.length, deliveries: state.rel.deliveries } };
}

async function runAction(state, action, payload, env) {
  if (action === 'order') return orderFlow(state, payload, env);
  if (action === 'queueEnqueue') return queueEnqueue(state, payload);
  if (action === 'queueDrain') return queueDrain(state, payload, env);
  return handleAction(state, action, payload);
}

// ─────────────────────────── 独立审计视图 ───────────────────────────
export function buildRelOracle(state, faults = {}) {
  const base = buildOracle(state);
  const rel = state.rel;
  return {
    ...base,
    rel: {
      paidOrders: state.orders.filter(o => o.paid).length,
      unpaidOrders: state.orders.filter(o => !o.paid).length,
      payments: rel.payments.map(p => ({ ...p })),
      channelOk: rel.payments.filter(p => p.status === 'ok').length,
      queueDepth: rel.queue.length,
      deliveries: rel.deliveries,
      uniqueJobsProcessed: new Set(rel.processedJobs).size,
      dupSkipped: rel.dupSkipped,
      auditLost: rel.auditLost,
      auditPersisted: rel.auditPersisted,
      fakeSuccessWithoutAudit: rel.fakeSuccessWithoutAudit,
      dupCredits: rel.dupCredits,
      maxInflight: rel.maxInflight,
      rejected: rel.rejected,
      recovered: { ...rel.recovered },
      faults: { ...faults },
    },
  };
}

function normalizeFaults(f = {}) {
  const out = {};
  for (const [k, v] of Object.entries(f || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v)) out[k] = { ...v };
    else out[k] = v;
  }
  return out;
}

// ─────────────────────────── HTTP 外壳 ───────────────────────────
export function startReliableTarget(opts = {}) {
  const {
    policies = {}, seed = 1, dataDir = null, faults: initialFaults = {}, onCrash = null,
  } = opts;
  const rel0 = relPolicies(policies);
  const journalFile = dataDir ? path.join(dataDir, 'ledger.journal') : null;
  const auditFile = dataDir ? path.join(dataDir, 'audit.ndjson') : null;
  let faults = normalizeFaults(initialFaults);

  let state;
  let recovered = { fromJournal: false, skippedTorn: 0, journalLines: 0 };
  if (rel0.durableLedger && journalFile && fs.existsSync(journalFile)) {
    const rec = loadJournal(journalFile);
    recovered = { fromJournal: !!rec.state, skippedTorn: rec.skippedTorn, journalLines: rec.lines };
    state = rec.state ? deserialize(rec.state, rel0) : freshState(rel0, seed);
  } else {
    state = freshState(rel0, seed);
  }
  state.rel.recovered = recovered;

  const appendJournal = () => {
    if (!journalFile) return;
    fs.appendFileSync(journalFile, serialize(state) + '\n');
  };

  const server = http.createServer((req, res) => {
    const send = (status, obj, after) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(obj), after ? () => after() : undefined);
    };
    const url = new URL(req.url, 'http://127.0.0.1');
    let raw = '';
    req.on('data', d => { raw += d; });
    req.on('end', () => {
      handle(url, req.headers, raw)
        .then(({ status, obj, crash }) => send(status, obj, crash && onCrash ? () => onCrash() : null))
        .catch(e => send(500, { ok: false, code: 'INTERNAL', error: String((e && e.message) || e) }));
    });
  });

  async function handle(url, headers, raw) {
    let body = {};
    if (raw) { try { body = JSON.parse(raw); } catch { return { status: 400, obj: { ok: false, code: 'BAD_JSON' } }; } }
    const oracleOk = headers[ORACLE_HEADER] === ORACLE_TOKEN;

    if (url.pathname === '/api/_oracle') {
      if (!oracleOk) return { status: 404, obj: { ok: false, code: 'NOT_FOUND' } };
      return { status: 200, obj: buildRelOracle(state, faults) };
    }
    if (url.pathname === '/api/_faults') {
      if (!oracleOk) return { status: 404, obj: { ok: false, code: 'NOT_FOUND' } };
      if (body.clear) faults = {};
      Object.assign(faults, normalizeFaults(body.set || {}));
      return { status: 200, obj: { ok: true, faults } };
    }

    const action = REL_ROUTES[url.pathname];
    if (!action) return { status: 404, obj: { ok: false, code: 'NOT_FOUND' } };
    const actorQ = url.searchParams.get('actor');
    const payload = actorQ ? { ...body, actor: actorQ } : body;
    const isWrite = action !== 'crawl';

    // 过载保护：并发超过上限立刻快速失败（不排队、不把负载全压进后端）
    if (state.policies.loadShedding && state.rel.inflight >= SIM_MAX_INFLIGHT) {
      state.rel.rejected += 1;
      if (state.rel.rejected === 1) {
        state.riskEvents.push({ seq: ++state.seq, kind: 'overload', actor: '-', detail: `并发超过 ${SIM_MAX_INFLIGHT}，快速失败 503` });
      }
      return { status: 503, obj: { ok: false, code: 'OVERLOADED' } };
    }
    state.rel.inflight += 1;
    if (state.rel.inflight > state.rel.maxInflight) state.rel.maxInflight = state.rel.inflight;

    try {
      const slow = Number(faults.slowMs) > 0 ? Number(faults.slowMs) : 0;
      // 读请求（crawl）不走写路径，但一样会被慢依赖 + 过载计入
      if (!isWrite) {
        if (slow) await sleep(slow);
        const r = await runAction(state, action, payload, { faults });
        return { status: r.status, obj: r };
      }
      if (slow) await sleep(slow);

      // ① 数据库连接中断（写库前失败）—— 什么都没发生
      if (faults.dbDown && faults.dbDown.remaining > 0) {
        faults.dbDown.remaining -= 1;
        return { status: 503, obj: { ok: false, code: 'DB_UNAVAILABLE' } };
      }

      const snapshot = structuredClone(state);   // 审计写失败要回滚，不能留半成品
      const auditBefore = state.audit.length;
      const r = await runAction(state, action, payload, { faults });
      const fresh = state.audit.slice(auditBefore);

      // ② 磁盘空间耗尽：审计 / 日志落盘失败
      if (fresh.length || r.ok) {
        const diskFail = faults.diskFull && faults.diskFull.remaining > 0;
        if (diskFail) {
          faults.diskFull.remaining -= 1;
          if (state.policies.auditFailsLoud) {
            state = snapshot;   // 回滚：不留「券发了但没留痕」的半成品
            return { status: 507, obj: { ok: false, code: 'AUDIT_WRITE_FAILED' } };
          }
          // 基线：try/catch 吞掉写失败 → 业务照常返回成功，但留痕已经没了
          state.rel.auditLost += fresh.length;
          state.rel.fakeSuccessWithoutAudit += 1;
        } else if (auditFile && fresh.length) {
          fs.appendFileSync(auditFile, fresh.map(e => JSON.stringify(e)).join('\n') + '\n');
          state.rel.auditPersisted += fresh.length;
        }
      }

      // ③ 账本日志：成功写入才追加（此刻响应还没发出去 —— 日志写残了，客户端也收不到成功）
      if (state.policies.durableLedger && journalFile && r.ok) appendJournal();

      // ④ 数据库连接中断（写入已提交，回包丢了）
      if (faults.dbLostAck && faults.dbLostAck.remaining > 0 && r.ok) {
        faults.dbLostAck.remaining -= 1;
        return { status: 503, obj: { ok: false, code: 'DB_CONNECTION_LOST' } };
      }

      // ⑤ 服务崩溃：这个动作成功之后进程直接退出
      let crash = false;
      if (faults.crashAfterAction && faults.crashAfterAction.action === action && (faults.crashAfterAction.remaining || 0) > 0 && r.ok) {
        faults.crashAfterAction.remaining -= 1;
        crash = true;
      }
      return { status: r.status, obj: r, crash };
    } finally {
      state.rel.inflight -= 1;
    }
  }

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        port,
        // close()：先停止接受新连接，再把 keep-alive 的空闲连接一起掐掉（否则 fetch 的连接池会让 close 挂住）
        close: () => new Promise((r) => {
          server.close(() => r());
          if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
        }),
      });
    });
  });
}
