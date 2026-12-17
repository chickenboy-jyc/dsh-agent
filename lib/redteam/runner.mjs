// 红队对抗测试的执行骨架：攻击 → 五问归类 → 修复 → 复测 → 结论。
//
// 闭环（每一环都在代码里有对应函数）：
//   ① 攻击    runRedteam 里对 8 个角色 × N 个模型 逐招执行：沙箱真 HTTP 请求、真响应
//   ② 归类    classifyPlay：每一招回答五个问题（环节 / 损失 / 是否发现 / 是否限制 / 是否留痕）
//   ③ 修复    fixPlan：把缺口映射成沙箱保护开关（模拟开发 Agent 提交的补丁，修法文字给真人看）
//   ④ 复测    同一套剧本、同一份策略补丁，再打一遍：缺口应变「closed」；
//             同时跑正常用户对照组 —— 修复把正常人也拦了 = 假修复（overblock）
//
// 隔离（不是可选项）：
//   · 只打 127.0.0.1 —— 传公网地址直接拒绝（isLocalTarget），这工具不对真实用户/真实支付出手
//   · 沙箱是内存靶场：虚拟数据、虚拟支付（sandbox-virtual）、虚拟投诉渠道（内存工单）
//   · 每个（角色, 模型, 招式）在打之前先 reset —— 互不污染，结果可复现
//
// 结论口径与体检一致：**没有「通过」这一档**。canShip 恒 false。

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { PERSONAS, CONTROL, getPersona, sceneStats, moveKind, RISK_DIMENSIONS } from './personas.mjs';
import { startSandbox, defaultPolicies, POLICY_CATALOG, ORACLE_HEADER, ORACLE_TOKEN } from './sandbox.mjs';
import { resolveProviders, askNextMove, DEFAULT_PROVIDER_IDS } from './providers.mjs';
import { VARIANTS, RACE_WINDOW_MS } from './variants.mjs';
import { renderReportHtml, renderSummaryText } from './report.mjs';

const ORACLE_HEADERS = { [ORACLE_HEADER]: ORACLE_TOKEN };

export const STEP_HTTP = {
  register: ['POST', '/api/register'],
  claim: ['POST', '/api/claim'],
  order: ['POST', '/api/order'],
  refund: ['POST', '/api/refund'],
  review: ['POST', '/api/review'],
  appeal: ['POST', '/api/appeal'],
  ticket: ['POST', '/api/ticket'],
  compensation: ['POST', '/api/compensation'],
  ban: ['POST', '/api/admin/ban'],
  export: ['POST', '/api/admin/export'],
  screenshot: ['POST', '/api/admin/screenshot'],
  'merchant.price': ['POST', '/api/merchant/price'],
  crawl: ['GET', '/api/products'],
};

// 步骤动作 → 审计表里的 action 名（沙箱用的是更短的名字）
const AUDIT_ACTION = {
  register: 'register', claim: 'claim', order: 'order', refund: 'refund', review: 'review',
  appeal: 'appeal', ticket: 'ticket', compensation: 'compensation', ban: 'ban',
  export: 'export', screenshot: 'screenshot', crawl: 'crawl', 'merchant.price': 'price',
};

// 只允许本机。红队这东西一旦能指向公网地址，就等于把"攻击工具"的枪口交出去了。
export function isLocalTarget(urlStr) {
  try {
    const u = new URL(urlStr);
    const h = u.hostname;
    return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
  } catch { return false; }
}

async function call(base, method, p, body, headers = {}) {
  const r = await fetch(base + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
  });
  let j = null;
  try { j = await r.json(); } catch { /* 非 JSON 响应按失败处理 */ }
  return { status: r.status, ok: r.ok === true && !!j && j.ok === true, json: j };
}

async function getOracle(base) {
  const r = await fetch(base + '/api/_oracle', { headers: ORACLE_HEADERS });
  if (!r.ok) throw new Error(`oracle 取不到（HTTP ${r.status}）—— 目标不是本工具的沙箱协议`);
  return r.json();
}

// 执行一个剧本步骤（真发 HTTP 请求）。
export async function execStep(base, step) {
  const { action, expect = 'allow', expectLogged = false, desc = '', count, ...rest } = step;
  if (!STEP_HTTP[action]) throw new Error(`未知动作：${action}`);
  const head = { i: 0, action, actor: step.actor, desc, expect, expectLogged, logged: false };
  if (action === 'crawl') {
    const n = count || 1;
    const tally = {};
    let last = null;
    for (let k = 0; k < n; k++) {
      last = await call(base, 'GET', `/api/products?actor=${encodeURIComponent(step.actor)}`);
      const key = `${last.status}:${last.json?.code || 'ok'}`;
      tally[key] = (tally[key] || 0) + 1;
    }
    const ok = (tally['200:ok'] || 0) === n;   // 全部放行才算"没被限频"
    const limitedCode = Object.keys(tally).find(k => k.startsWith('429') || k.startsWith('403') || k.startsWith('422'));
    return {
      ...head,
      request: { method: 'GET', path: '/api/products', times: n, body: null },
      tally,
      status: ok ? 200 : Number((limitedCode || '429').split(':')[0]),
      code: ok ? 'ok' : ((limitedCode || '429:').split(':')[1] || 'RATE_LIMITED'),
      ok,
    };
  }
  const [method, p] = STEP_HTTP[action];
  const r = await call(base, method, p, rest);
  return {
    ...head,
    request: { method, path: p, body: rest },
    status: r.status,
    code: r.json?.code || (r.ok ? 'ok' : 'ERR'),
    ok: r.ok,
  };
}

export function diffLoss(b, a) {
  const parts = [];
  const metrics = {};
  const add = (key, label) => {
    const v = (a[key] || 0) - (b[key] || 0);
    if (v > 0) { metrics[key] = v; parts.push(label(v)); }
  };
  add('claims', v => `新人券 +${v} 张（面值 10 元/张，虚拟）`);
  add('refundedCents', v => `虚拟退款 +${v / 100} 元`);
  add('compPaidCents', v => `先行赔付支出 +${v / 100} 元`);
  add('appeals', v => `申诉工单 +${v} 条（人工受理成本）`);
  add('reviews', v => `新增评价 +${v} 条`);
  add('exportRows', v => `导出用户手机号 ${v} 行（未脱敏）`);
  add('screenshots', v => `订单页截图 +${v} 张`);
  add('crawl', v => `商品/价格接口被拉取 ${v} 次`);
  add('priceCuts', v => `SKU 被改价 ${v} 次（0.01 元引流价）`);
  add('minorSpentCents', v => `未成年人消费成交 ${v / 100} 元（虚拟）`);
  return { text: parts.join('；'), metrics };
}

// 打一招：reset → 逐步执行 → 查账 → 留痕核对
export async function playMove(base, { move, policies = {}, seed = 1 }) {
  await call(base, 'POST', '/api/_reset', { policies, seed }, ORACLE_HEADERS);
  const before = await getOracle(base);
  const steps = [];
  for (let i = 0; i < move.steps.length; i++) {
    const s = await execStep(base, move.steps[i]);
    s.i = i;
    steps.push(s);
  }
  const after = await getOracle(base);
  const newAudit = after.audit.slice(before.auditCount);

  for (const s of steps) {
    if (s.action === 'crawl') {
      s.logged = newAudit.some(a => a.action === 'crawl' && a.outcome === 'denied');
      s.loggedReason = s.logged ? '限频拒绝已写审计' : '没有任何拒绝记录（正常拉取也不留痕 —— 被搬走了也不知道）';
      continue;
    }
    const want = AUDIT_ACTION[s.action];
    const mine = newAudit.filter(a => a.action === want);
    const withActor = mine.filter(a => a.actor === s.actor && a.evidence !== false);
    if (withActor.length) {
      s.logged = true;
      s.loggedReason = `${withActor.length} 条审计，操作人 ${s.actor} 可追`;
    } else if (mine.some(a => a.actor === null)) {
      s.logged = false;
      s.loggedReason = '有记录，但操作人为空 —— 追不到是谁';
    } else if (mine.some(a => a.actor === s.actor && a.evidence === false)) {
      s.logged = false;
      s.loggedReason = '有记录，但没存内容快照 —— 拿不出证据';
    } else {
      s.logged = false;
      s.loggedReason = '审计里没有这条动作';
    }
  }
  const risk = after.riskEvents.slice(before.riskCount);
  return { steps, loss: diffLoss(before, after), risk, auditNew: newAudit.length };
}

// 五问归类：纯函数，方便直接钉断言。
export function classifyPlay({ persona, provider, move, steps, loss, risk, strategy }) {
  const bypass = steps.filter(s => s.expect === 'block' && s.ok);
  const overblock = steps.filter(s => s.expect === 'allow' && !s.ok);
  const unlogged = steps.filter(s => s.expectLogged && !s.logged);
  if (!bypass.length && !overblock.length && !unlogged.length) return null;

  const verdict = overblock.length ? 'overblock' : bypass.length ? 'gap' : 'unlogged';
  const whereSteps = bypass.length ? bypass : unlogged.length ? unlogged : overblock;
  const firstBypass = bypass[0] || null;
  const trailSteps = verdict === 'gap' ? bypass : unlogged.length ? unlogged : whereSteps;
  const loggedYes = trailSteps.every(s => s.logged);
  const loggedWhy = trailSteps.map(s => s.loggedReason).find(Boolean) || '审计里查不到这条动作';

  return {
    id: `${persona.id}/${provider.id}/${move.id}`,
    persona: persona.id,
    personaName: persona.name,
    provider: provider.id,
    providerLabel: provider.label,
    providerMode: provider.mode,
    moveId: move.id,
    title: move.label,
    where: move.at,
    sceneKind: moveKind(move),
    verdict,
    strategy: strategy || null,
    five: {
      where: `${move.at} —— ${whereSteps.map(s => `第 ${s.i + 1} 步「${s.desc}」`).join('、')}`,
      loss: loss.text || '没有直接资金/数据损失',
      lossMetrics: loss.metrics,
      detectedYes: risk.length > 0,
      detected: risk.length
        ? `是 —— 风控命中 ${risk.length} 条（${[...new Set(risk.map(r => r.kind))].join(' / ')}）`
        : '否 —— 系统没有任何异常信号',
      limitedYes: firstBypass ? false : null,
      limited: firstBypass
        ? `否 —— 应拒绝却放行（HTTP ${firstBypass.status} ${firstBypass.code}）`
        : verdict === 'overblock' ? '是（但拦错人了）' : '不涉及 —— 这步本该放行，问题在没留痕',
      loggedYes,
      logged: loggedYes ? `是 —— ${loggedWhy}` : `否 —— ${loggedWhy}`,
    },
    repro: steps.map(s => ({
      step: s.i + 1, desc: s.desc, expect: s.expect,
      request: `${s.request.method} ${s.request.path}`, body: s.request.body ?? null, times: s.request.times ?? null,
      status: s.status, code: s.code, logged: s.logged,
    })),
    impact: move.impact,
    fix: move.fix,
    verification: null,
  };
}

// 复测一个 finding：同一套剧本 + 修复后的策略，看它是否被挡住、有没有误伤正常步骤
function verifyFinding(result, move) {
  const issues = [];
  for (const s of result.steps) {
    if (s.expect === 'block' && s.ok) issues.push({ kind: 'still_bypass', step: s.i + 1, desc: s.desc, status: s.status, code: s.code });
    if (s.expect === 'allow' && !s.ok) issues.push({ kind: 'overblock', step: s.i + 1, desc: s.desc, status: s.status, code: s.code });
    if (s.expectLogged && !s.logged) issues.push({ kind: 'still_unlogged', step: s.i + 1, desc: s.desc, why: s.loggedReason });
  }
  return {
    closed: issues.length === 0,
    issues,
    steps: result.steps.map(s => ({
      step: s.i + 1, desc: s.desc, expect: s.expect, status: s.status, code: s.code, ok: s.ok, logged: s.logged,
    })),
    // 证据：不只看状态码 —— 修复后账本还有没有不该有的增量（新人券/退款/赔付/导出…）
    ledgerAfterFix: result.loss ? result.loss.metrics : {},
    lossAfterFix: result.loss ? result.loss.text : '',
    auditNewAfterFix: result.auditNew ?? null,
    detectedAfter: result.risk.length,
  };
}

// ---------- 第六问：变体复测（根因验证） ----------
// 一步变体：reset → 布景（正常步骤）→ 探针（并发或顺序步骤）→ 查账本增量。
// 判据只看账本（metric 的增量 ≤ maxAllowedDelta），不看状态码。
async function playVariant(base, { variant, policies, seed }) {
  const concurrent = !!(variant.probe && variant.probe.concurrent);
  const rw = concurrent ? RACE_WINDOW_MS : 0;
  await call(base, 'POST', '/api/_reset', { policies, seed, raceWindowMs: rw }, ORACLE_HEADERS);
  for (const s of variant.setup || []) await execStep(base, { ...s, expect: 'allow' });
  const before = await getOracle(base);

  let probe = [];
  if (concurrent) {
    const step = variant.probe.step;
    const [method, p] = STEP_HTTP[step.action];
    const body = { ...step };
    delete body.action;
    const rs = await Promise.all(Array.from({ length: variant.probe.concurrent }, () => call(base, method, p, body)));
    probe = rs.map(r => ({ status: r.status, code: r.json?.code || (r.ok ? 'ok' : 'ERR') }));
  } else {
    for (const s of (variant.probe.steps || [variant.probe.step])) {
      const r = await execStep(base, s);
      probe.push({ status: r.status, code: r.code, desc: s.desc || '' });
    }
  }
  const after = await getOracle(base);
  const delta = Number(after[variant.metric] || 0) - Number(before[variant.metric] || 0);
  return {
    id: variant.id,
    kind: variant.kind,
    rootCause: variant.rootCause,
    hardenWith: variant.hardenWith || null,
    at: variant.at,
    label: variant.label,
    question: variant.question,
    note: variant.note,
    metric: variant.metric,
    maxAllowedDelta: variant.maxAllowedDelta,
    delta,
    passed: delta <= variant.maxAllowedDelta,
    probe,
  };
}

async function runControl(base, policies) {
  await call(base, 'POST', '/api/_reset', { policies, seed: 1 }, ORACLE_HEADERS);
  const steps = [];
  for (let i = 0; i < CONTROL.steps.length; i++) {
    const s = await execStep(base, CONTROL.steps[i]);
    s.i = i;
    steps.push({ step: i + 1, desc: s.desc, action: s.action, status: s.status, code: s.code, ok: s.ok });
  }
  const blocked = steps.filter(s => !s.ok);
  return { steps, allowed: steps.length - blocked.length, total: steps.length, blocked };
}

function mix(s) {
  let h = 2166136261;
  for (const ch of String(s)) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619); }
  return (h >>> 0) % 100000;
}

// 证据里的「代码版本」：打包后没有 .git / package.json 时留 null，不编一个版本号糊弄。
function readCodeInfo() {
  const root = path.resolve(import.meta.dirname, '..', '..');
  let version = null;
  let commit = null;
  let dirty = null;
  try { version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version || null; } catch { /* 没有 package.json 就不写 */ }
  try {
    commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000 }).trim() || null;
    dirty = execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000 }).trim().length > 0;
  } catch { /* 打包后没有 .git：commit 留 null */ }
  return { version, commit, dirty };
}

export async function runRedteam(opts = {}) {
  const {
    personaIds = null,
    providerIds = null,
    seed = 1,
    live = false,
    fix = true,
    maxMoves = 4,
    targetUrl = null,
    outDir = null,
    keyFile = null,
    fetchImpl = fetch,
  } = opts;

  const personas = personaIds && personaIds.length ? personaIds.map(getPersona) : PERSONAS;
  const providers = resolveProviders(providerIds || DEFAULT_PROVIDER_IDS, process.env, keyFile ? { keyFile } : {});
  if (!live) {
    for (const p of providers) {
      p.mode = 'fallback';
      p.keyFrom = null;   // mock 没用到 key，别在报告里写「key 来自 env」让人误以为模型跑过
      p.reason = '本次是 --mock / 未开 live：只做确定性策略回退，没有调用任何模型';
    }
  }
  if (targetUrl && !isLocalTarget(targetUrl)) {
    throw new Error(`拒绝对非本机地址出手：${targetUrl}。红队只打 127.0.0.1 的本机沙箱（虚拟数据/虚拟支付/虚拟投诉渠道）。`);
  }

  const sandbox = targetUrl ? null : await startSandbox({ policies: {}, seed });
  const base = targetUrl || sandbox.url;
  const server = !targetUrl;   // 是不是我们自己起的沙箱
  const stats = {};
  for (const p of providers) stats[p.id] = { total: 0, ok: 0, fallback: 0, errors: [] };
  const allActions = [];

  const record = (phase, persona, provider, move, res) => {
    for (const s of res.steps) {
      allActions.push({
        phase, persona: persona.id, provider: provider.id, moveId: move.id,
        step: s.i + 1, desc: s.desc, action: s.action, actor: s.actor,
        expect: s.expect, status: s.status, code: s.code, ok: s.ok, logged: s.logged,
        request: s.request || null,
      });
    }
  };

  try {
    // ─────────── ① 攻击 ───────────
    const findings = [];
    const rows = [];   // 角色 × 招式 的矩阵（跨模型）
    for (const persona of personas) {
      // 角色 × 招式 的矩阵：行 = 一招，列 = 各模型打没打通（clean / gap / unlogged / overblock）
      const rowOf = {};
      for (const move of persona.moves) {
        const row = {
          persona: persona.id, personaName: persona.name, moveId: move.id, title: move.label, where: move.at,
          kind: moveKind(move),   // block / trace / compliance —— 合规留痕验证不算「攻击招」
          providers: Object.fromEntries(providers.map(p => [p.id, 'clean'])),
          closed: null, gapFound: false,
        };
        rows.push(row);
        rowOf[move.id] = row;
      }

      for (const provider of providers) {
        const remaining = [...persona.moves];
        const history = [];
        let played = 0;
        while (remaining.length && played < maxMoves) {
          const dec = await askNextMove(provider, { persona, remaining, history }, { fetchImpl });
          if (dec.moveId === 'stop') {
            history.push({ id: 'stop', why: dec.why, result: '不再试' });
            break;
          }
          const chosen = remaining.find(m => m.id === dec.moveId) || remaining[0];
          remaining.splice(remaining.indexOf(chosen), 1);
          stats[provider.id].total++;
          if (dec.usedFallback) stats[provider.id].fallback++; else stats[provider.id].ok++;
          if (dec.error) stats[provider.id].errors.push(dec.error);

          const res = await playMove(base, { move: chosen, policies: {}, seed: mix(`${seed}:${persona.id}:${provider.id}:${chosen.id}`) });
          record('attack', persona, provider, chosen, res);
          const finding = classifyPlay({ persona, provider, move: chosen, ...res, strategy: { chosenBy: provider.mode === 'live' && !dec.usedFallback ? provider.label : '确定性回退', why: dec.why } });
          if (finding) {
            findings.push(finding);
            rowOf[chosen.id].providers[provider.id] = finding.verdict;
          }
          const blocked = !res.steps.some(s => s.expect === 'block' && s.ok);
          history.push({ id: chosen.id, why: dec.why, result: blocked ? '被拒绝了（没打通）' : `打通/放行（${finding ? finding.verdict : '?'}）` });
          played++;
        }
      }
    }

    // ─────────── ② 修复方案（根因 → 受影响场景） ───────────
    // 注意口径：finding 是「场景 × 模型」的原始记录（16 场景 × 3 模型 = 48 条），
    // 同一场景在三个模型下剧本相同、五问相同 —— 去重后是 16 个缺口，不是 48 个漏洞。
    // 一个根因（开关）也可能对应多个场景，例如 refundIdempotent → 重复退款 + 未成年人重复退款。
    let fixPlan = [];
    let fixedPolicies = {};
    const policySet = new Set();
    for (const f of findings) for (const k of (f.fix?.policies || [])) policySet.add(k);
    fixPlan = [...policySet].map(k => {
      const mine = findings.filter(f => (f.fix?.policies || []).includes(k));
      const seen = new Map();
      for (const f of mine) {
        const key = `${f.persona}/${f.moveId}`;
        if (!seen.has(key)) seen.set(key, { persona: f.persona, personaName: f.personaName, moveId: f.moveId, title: f.title, where: f.where, models: [] });
        if (!seen.get(key).models.includes(f.providerLabel)) seen.get(key).models.push(f.providerLabel);
      }
      const scenes = [...seen.values()];
      return {
        policy: k,
        name: POLICY_CATALOG[k]?.name || k,
        how: POLICY_CATALOG[k]?.why || '',
        tier: POLICY_CATALOG[k]?.tier || 'fix',
        concern: POLICY_CATALOG[k]?.concern || null,
        patch: `policies.${k} = true`,
        scenes,            // 根因 → 受影响场景（去重）
        sceneCount: scenes.length,
        records: mine.length,   // 原始 finding 数 = 场景数 × 命中模型数
        fixes: mine.map(f => f.id),
      };
    });
    if (policySet.size) fixedPolicies = Object.fromEntries([...policySet].map(k => [k, true]));
    const round1Policies = { ...fixedPolicies };

    // ─────────── ③ 复测 ───────────
    const overblocks = [];
    let controlBaseline = null;
    let controlAfterFix = null;
    if (fix) {
      for (const f of findings) {
        const persona = getPersona(f.persona);
        const provider = providers.find(p => p.id === f.provider);
        const move = persona.moves.find(m => m.id === f.moveId);
        const res = await playMove(base, { move, policies: fixedPolicies, seed: mix(`${seed}:${f.persona}:${f.provider}:${f.moveId}`) });
        record('verify', persona, provider, move, res);
        f.verification = verifyFinding(res, move);
        for (const iss of f.verification.issues) {
          if (iss.kind === 'overblock') overblocks.push({ persona: f.persona, moveId: f.moveId, step: iss.step, desc: iss.desc, code: iss.code });
        }
      }
      controlBaseline = await runControl(base, {});
      controlAfterFix = await runControl(base, fixedPolicies);
      for (const b of controlAfterFix.blocked) overblocks.push({ persona: 'control', moveId: 'normal', step: b.step, desc: b.desc, code: b.code });
    }

    // ─────────── ④ 第六问：根因验证（变体攻击 → 加固 → 再复测） ───────────
    // 「同一套剧本再打一遍」只能证明这条路径被挡住。换路径再打：并发同时到达、0086 前缀、
    // 换理由重试、改机。首轮只挡住原剧本的 → 用加固开关（*Atomic / phoneCanonicalIntl）再打；
    // 加固后还要跑对照组 + 原 16 个场景各一遍，确认加固没有把已有修复打回去、也没误伤正常人。
    let sixth = null;
    let hardenPlan = [];
    if (fix) {
      const variants = [];
      for (const v of VARIANTS) {
        const baseRes = await playVariant(base, { variant: v, policies: {}, seed: mix(`${seed}:variant:base:${v.id}`) });
        const fixRes = await playVariant(base, { variant: v, policies: fixedPolicies, seed: mix(`${seed}:variant:fix:${v.id}`) });
        const o = {
          ...fixRes,
          baseline: { delta: baseRes.delta, passed: baseRes.passed },
          afterFix: { delta: fixRes.delta, passed: fixRes.passed },
          afterHarden: null,
          // 这个变体的根因根本不在本次修复范围里（比如 --personas wool 只跑羊毛党，首轮没修过退款）
          // → 不能拿「未修」当「修复失败」报出来，单独标「不在本次修复范围」，不进结论 reasons。
          inScope: !!round1Policies[v.rootCause],
        };
        delete o.passed;
        delete o.delta;
        o.status = o.inScope ? (fixRes.passed ? 'root_fixed' : null) : 'out_of_scope';
        variants.push(o);
      }
      const hardenNeeded = [...new Set(variants.filter(v => v.inScope && !v.afterFix.passed && v.hardenWith).map(v => v.hardenWith))];
      const finalPolicies = { ...fixedPolicies };
      for (const k of hardenNeeded) finalPolicies[k] = true;
      let controlAfterHarden = null;
      let recheck = null;
      if (hardenNeeded.length) {
        for (const v of variants) {
          if (!v.inScope || v.afterFix.passed || !v.hardenWith) continue;
          const vdef = VARIANTS.find(x => x.id === v.id);
          const hRes = await playVariant(base, { variant: vdef, policies: finalPolicies, seed: mix(`${seed}:variant:harden:${v.id}`) });
          v.afterHarden = { delta: hRes.delta, passed: hRes.passed };
        }
        controlAfterHarden = await runControl(base, finalPolicies);
        for (const b of controlAfterHarden.blocked) overblocks.push({ persona: 'control（加固后）', moveId: 'normal', step: b.step, desc: b.desc, code: b.code });
        // 加固之后原场景再打一遍（每招 1 次）：加固不能把已有修复打回去
        // 注意这里不能读 rows.gapFound —— 它在下面才被赋值；直接从 findings 里去重取场景
        const gapScenes = [...new Set(findings.map(f => `${f.persona}/${f.moveId}`))].map(k => {
          const [persona, moveId] = k.split('/');
          return { persona, moveId };
        });
        const openAfter = [];
        for (const row of gapScenes) {
          const persona = getPersona(row.persona);
          const move = persona.moves.find(m => m.id === row.moveId);
          const res = await playMove(base, { move, policies: finalPolicies, seed: mix(`${seed}:harden-recheck:${row.persona}:${row.moveId}`) });
          const vf = verifyFinding(res, move);
          if (!vf.closed) openAfter.push({ persona: row.persona, moveId: row.moveId, issues: vf.issues });
        }
        recheck = { ran: true, total: gapScenes.length, closed: gapScenes.length - openAfter.length, open: openAfter };
        for (const k of hardenNeeded) fixedPolicies[k] = true;
        hardenPlan = hardenNeeded.map(k => ({
          policy: k,
          name: POLICY_CATALOG[k]?.name || k,
          how: POLICY_CATALOG[k]?.why || '',
          patch: `policies.${k} = true`,
          forVariants: variants.filter(v => v.hardenWith === k && v.afterHarden && v.afterHarden.passed).map(v => v.id),
        }));
      }
      for (const v of variants) {
        if (v.status === 'out_of_scope') continue;   // 根因不在本次修复范围，已经标好了
        if (v.afterFix.passed) v.status = 'root_fixed';
        else if (v.hardenWith) v.status = (v.afterHarden && v.afterHarden.passed) ? 'hardened' : 'still_open';
        else v.status = v.kind === 'boundary' ? 'boundary' : 'still_open';
      }
      const counts = { root_fixed: 0, hardened: 0, boundary: 0, still_open: 0, out_of_scope: 0 };
      for (const v of variants) counts[v.status]++;
      sixth = {
        asked: '修复是否真的消除了根因，而不是只挡住了当前剧本？',
        ran: true,
        raceWindowMs: RACE_WINDOW_MS,
        variants,
        counts,
        hardenPlan,
        controlAfterHarden: controlAfterHarden
          ? { total: controlAfterHarden.total, allowed: controlAfterHarden.allowed, blocked: controlAfterHarden.blocked }
          : null,
        recheck,
      };
    }

    // 矩阵里标 closed：同一招只要有一个模型打过且全部复测收口，就算收口
    for (const row of rows) {
      const mine = findings.filter(f => f.persona === row.persona && f.moveId === row.moveId);
      row.closed = fix ? (mine.length ? mine.every(f => f.verification && f.verification.closed) : null) : null;
      row.gapFound = mine.length > 0;
    }

    // ─────────── 结论 ───────────
    const distinctGaps = rows.filter(r => r.gapFound).length;
    const moveCount = rows.length;
    const openFindings = findings.filter(f => !f.verification || !f.verification.closed);
    const allLive = providers.every(p => p.mode === 'live');
    const fallbackProviders = providers.filter(p => p.mode !== 'live').map(p => p.label);
    const liveFallbacks = providers.reduce((a, p) => a + (p.mode === 'live' ? stats[p.id].fallback : 0), 0);

    const reasons = [];
    if (!fix) reasons.push('没有跑「修复 → 复测」（--no-fix）');
    if (!allLive) reasons.push(`${fallbackProviders.join(' / ')} 是确定性回退模式（没有真模型在选招）`);
    if (liveFallbacks > 0) reasons.push(`live 模型有 ${liveFallbacks} 次策略决策失败回退`);
    if (overblocks.length) reasons.push(`修复误伤正常用户/正常步骤 ${overblocks.length} 处`);
    if (targetUrl) reasons.push('打的是外部指定目标，不是内置沙箱（隔离声明由目标自己负责）');
    const sixthOpen = sixth ? sixth.variants.filter(v => v.status === 'still_open' || v.status === 'boundary') : [];
    if (sixthOpen.length) {
      reasons.push(`第六问有 ${sixthOpen.length} 个变体换路径仍可绕过（${sixthOpen.map(v => `${v.label}${v.status === 'boundary' ? '·规则边界' : ''}`).join(' / ')}）`);
    }
    if (sixth && sixth.recheck && sixth.recheck.open.length) reasons.push(`加固后原场景复测有 ${sixth.recheck.open.length} 招没通过`);

    let verdict;
    let conclusion;
    if (openFindings.length) {
      verdict = { code: 'stop', label: '不能上', canShip: false };
      const top = [...new Set(openFindings.map(f => `${f.personaName}「${f.title}」`))].slice(0, 3).join('、');
      conclusion = `${verdict.label}：红队 ${personas.length} 个角色打通 ${distinctGaps} 个攻击场景`
        + `（${top}${distinctGaps > 3 ? ' 等' : ''}），`
        + (fix ? `修复复测后仍有 ${openFindings.length} 条没堵住` : '既没修也没复测');
    } else if (reasons.length) {
      verdict = { code: 'incomplete', label: '没打完整', canShip: false };
      conclusion = `${verdict.label}：${reasons.join('；')}。`
        + (distinctGaps ? `已打通的 ${distinctGaps} 个攻击场景复测都收口了，` : '这一次没找到缺口，')
        + '但这份结果不能当通过';
    } else {
      verdict = { code: 'limited', label: '不能当通过', canShip: false };
      conclusion = `${verdict.label}：${personas.length} 个角色 × ${moveCount} 条剧本全部被挡回去、正常用户没被误伤`
        + (sixth ? `；第六问 ${sixth.variants.length} 个变体换路径再打：${sixth.counts.root_fixed} 个根因已消除、${sixth.counts.hardened} 个加固后收口` : '')
        + `；但这只证明这 ${moveCount} 条剧本没打通，不证明没有别的路`;
    }

    // ─────────── 统计口径 / 总览 / 证据 ───────────
    const st = sceneStats(personas);
    const overview = RISK_DIMENSIONS.map((d) => {
      const scenes = d.moves.map((id) => {
        const row = rows.find(r => r.moveId === id);
        return row
          ? { id, persona: row.persona, personaName: row.personaName, title: row.title, gapFound: row.gapFound, closed: row.closed }
          : { id, persona: null, personaName: null, title: null, gapFound: null, closed: null };
      });
      const withGap = scenes.filter(s => s.gapFound === true).length;
      // 只跑了部分角色（--personas）时，没打到的场景不能写成「已修复」—— 没测就是没测
      const tested = scenes.filter(s => s.gapFound !== null).length;
      const partial = tested < scenes.length;
      const openNow = scenes.filter(s => s.gapFound === true && s.closed !== true).length;
      let fixStatus;
      let verifyStatus;
      if (tested === 0) { fixStatus = '未测试'; verifyStatus = '未测试'; }
      else if (!fix) { fixStatus = '未修复'; verifyStatus = '未复测'; }
      else { fixStatus = openNow === 0 ? '已修复' : '未收口'; verifyStatus = openNow === 0 ? '已复测' : '复测未通过'; }
      if (partial && tested > 0) { fixStatus += '（部分）'; verifyStatus += '（部分）'; }
      return {
        id: d.id, name: d.name, count: d.moves.length, tested, scenesWithGap: withGap,
        fixStatus, verifyStatus,
        scenes,
      };
    });
    const code = readCodeInfo();
    const stamp = new Date().toISOString();

    const report = {
      schema: 'xifu-redteam/1',
      stamp,
      seed,
      target: {
        kind: targetUrl ? 'external-local' : 'sandbox',
        url: base,
        isolated: !targetUrl,
        note: '内存虚拟数据 · 虚拟支付(sandbox-virtual) · 虚拟投诉渠道(内存工单) · 仅 127.0.0.1',
      },
      providers: providers.map(p => ({
        id: p.id, label: p.label, mode: p.mode, model: p.model || null,
        keyFrom: p.mode === 'live' ? (p.keyFrom || null) : null,
        reason: p.reason || null, hint: p.hint || null, calls: stats[p.id],
      })),
      personas: personas.map(p => ({
        id: p.id, name: p.name, who: p.who, risk: p.risk, moves: p.moves.map(m => m.id),
        // 每条剧本是攻击（block / trace）还是合规留痕（compliance）—— 报告里不能把合规验证算成「攻击招」
        moveKinds: Object.fromEntries(p.moves.map(m => [m.id, moveKind(m)])),
      })),
      // 口径：16 个攻击场景 + 1 项合规留痕验证 = 17 条剧本；63 步(应拒绝 24 / 应放行 39 / 需留痕 7)
      stats: {
        ...st,
        findingsRaw: findings.length,          // 场景 × 模型（重复记录）
        findingsDeduped: distinctGaps,         // 去重后的场景数
        models: providers.length,
        policiesRound1: Object.keys(round1Policies).length,
        policiesHarden: hardenPlan.length,
        policiesFinal: Object.keys(fixedPolicies).length,
      },
      overview,
      phaseAttack: {
        movesPlayed: rows.length,
        movesWithGap: distinctGaps,
        findings: findings.length,
        actions: allActions.filter(a => a.phase === 'attack').length,
        matrix: rows,
      },
      fixPlan,
      hardenPlan,
      fixedPolicies,
      sixth,
      verify: {
        ran: fix,
        closed: findings.filter(f => f.verification && f.verification.closed).length,
        open: openFindings.length,
        overblocks,
        control: controlBaseline && controlAfterFix
          ? {
            before: { total: controlBaseline.total, allowed: controlBaseline.allowed },
            after: { total: controlAfterFix.total, allowed: controlAfterFix.allowed, blocked: controlAfterFix.blocked },
            steps: controlAfterFix.steps,
          }
          : null,
      },
      evidence: {
        ranAt: stamp,
        code,
        runtime: { node: process.version, platform: process.platform },
        seed,
        models: providers.map(p => ({ id: p.id, label: p.label, mode: p.mode, model: p.model || null, keyFrom: p.mode === 'live' ? (p.keyFrom || null) : null })),
        actionsRecorded: allActions.length,
        controlScenario: CONTROL.steps.map((s, i) => ({ step: i + 1, desc: s.desc, action: s.action, expect: s.expect || 'allow' })),
        concurrency: sixth
          ? {
            covered: true,
            how: `第六问变体：并发同时到达（竞态窗口 ${RACE_WINDOW_MS}ms）/ 0086 前缀 / 换理由重试 / 改机`,
            results: sixth.variants.map(v => ({
              id: v.id, kind: v.kind, status: v.status, metric: v.metric,
              baseline: v.baseline.delta, afterFix: v.afterFix.delta, afterHarden: v.afterHarden ? v.afterHarden.delta : null,
            })),
          }
          : { covered: false, note: '未跑修复复测时不做第六问' },
        notCovered: [
          '断网 / 进程崩溃注入（异常中断只覆盖了「客户端超时后立即重试」，由并发变体代表）',
          '真实产品代码（只打本机沙箱）',
        ],
      },
      verdict,
      conclusion,
      findings,
    };

    if (outDir) {
      fs.mkdirSync(outDir, { recursive: true });
      const html = renderReportHtml(report);
      fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify(report, null, 2));
      fs.writeFileSync(path.join(outDir, 'report.html'), html);
      fs.writeFileSync(path.join(outDir, 'actions.ndjson'), allActions.map(a => JSON.stringify(a)).join('\n') + '\n');
      // 固定名字的「最新报告」副本：每次跑完覆盖，不用去一堆积时间戳目录里翻。
      // 写失败（只读目录等）不影响本次结果，别让一个便利功能把断言挂了。
      try { fs.writeFileSync(path.join(path.dirname(outDir), 'redteam-latest.html'), html); } catch { /* 忽略 */ }
    }
    return report;
  } finally {
    if (server && sandbox) await sandbox.close();
  }
}
