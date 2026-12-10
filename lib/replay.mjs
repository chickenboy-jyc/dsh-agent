// 链路回放 + 自动归因
//
// 这是整套东西里最该有的一个文件。
// 因为"改完试一下"和"回拉链路"的区别，就在能不能把失败归到一类原因上：
//   召回数据脏 / 参数传错 / 规划跑偏 —— 三种原因，三种完全不同的修法。
// 猜错了就是白改一轮。

import fs from 'node:fs';
import path from 'node:path';

export const CAUSE = {
  DATA_DIRTY: '数据脏（工具返回了不可信内容）',
  ARGS_WRONG: '参数错（模型给的入参不合法）',
  PLAN_DRIFT: '规划跑偏（选了不存在的工具/拆出了坏域）',
  TOOL_BROKEN: '工具坏（自己抛错或结构不对）',
  TIMEOUT: '超时（拿到的是半截）',
  EMPTY: '空结果（要么条件错要么真没有）',
  MODEL_BAD: '模型输出不可用（空/非JSON）',
  CHANNEL: '通道故障（key/网络/harness 没响应）',
  HARNESS_BUSY: 'harness 被占用（另一个实例在跑，等它跑完）',
  LOOP: '循环调用（同一工具同参数反复调）',
  NONE: '—',
};

// 中文文案是给人看的，代号是给程序用的。
// 之前前端靠"中文字符串包含"来选修法，文案改一个字就静默失效：
// 修法那一栏直接空着，而用户不知道为什么空 —— 这正是这台机器最恨的静默降级。
// 所以 analyze 的每条结果都带一个稳定代号，前端用代号查表，文案随便改。
const CODE_OF = Object.fromEntries(Object.entries(CAUSE).map(([k, v]) => [v, k]));

export function readTrace(runDir) {
  const file = path.join(runDir, 'trace.ndjson');
  if (!fs.existsSync(file)) throw new Error(`找不到 trace：${file}`);
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  const events = [];
  let bad = 0;
  for (const l of lines) {
    try { events.push(JSON.parse(l)); } catch { bad++; }
  }
  // 坏行必须留痕。
  //
  // 原来这里是 `.map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)`，
  // 一行坏了它就静默消失。而回放的全部意义是"回拉整条链路"，少一条事件，
  // 归因就会指向错的步骤 —— 而且错得看不出来：报告照样出，只是理由不对。
  //
  // 这条是这台工具扫自己时报出来的（`失败被兜成"看起来正常"的值`）。
  // 它报得对：我当时写的确实是静默丢弃。
  if (bad) {
    console.warn(`[replay] ${file} 里有 ${bad} 行解析失败，已跳过 —— 本次归因基于剩余 ${events.length} 条事件，可能不完整`);
  }
  return events;
}

// 把事件流归因：每个 step 打一个 cause 标签
export function analyze(events) {
  const findings = [];
  const seenCalls = new Map();
  const pushed = new Set();
  const push = (f) => {
    // 同一步同一句话只记一次 —— 否则一个拆域不合格会同时被归成"工具坏"和"规划跑偏"
    const k = `${f.seq}|${f.cause}|${f.message}`;
    if (pushed.has(k)) return;
    pushed.add(k);
    // causeCode 是稳定代号（DATA_DIRTY / ARGS_WRONG…），cause 是中文文案。
    // 两者都带出去：一个给前端查修法，一个给人读。
    findings.push({ ...f, causeCode: CODE_OF[f.cause] || 'UNKNOWN' });
  };

  for (const e of events) {
    if (e.kind === 'error') {
      // 判断顺序很重要：通道问题必须排在最前。
      // 一条"拆域失败：AUTH 401"如果先匹配到"拆域"就归成规划跑偏，
      // 接着有人会去改 prompt —— 而真正的修法是换 key。
      // 给出一个错误的修法，比不给结论更糟。
      const cause = causeOfEvent(e);
      // cause 为 null 表示这条是后果不是原因（例如"前面全失败"的汇总连坐），不进归因表
      if (cause) {
        push({ seq: e.seq, where: e.where, cause, message: e.message || '', evidence: e.detail || e.message || '' });
      }
    }

    if (e.kind === 'guard_in' && e.guard && e.guard.ok === false) {
      push({
        seq: e.seq, where: e.tool, cause: CAUSE.ARGS_WRONG,
        message: `入参校验不过：${e.guard.code} ${e.guard.detail || ''}`,
        evidence: e.guard.errors ? JSON.stringify(e.guard.errors) : e.guard.warning,
      });
    }

    if (e.kind === 'guard_out' && e.guard && e.guard.ok === false) {
      const g = e.guard;
      const map = {
        empty: CAUSE.EMPTY,
        malformed: CAUSE.TOOL_BROKEN,
        timeout: CAUSE.TIMEOUT,
        suspicious: CAUSE.DATA_DIRTY,
        stale: CAUSE.DATA_DIRTY,
        reject: CAUSE.ARGS_WRONG,   // 工具自己判定"换参数能成"
      };
      push({
        seq: e.seq, where: e.tool, cause: map[g.kind] || CAUSE.DATA_DIRTY,
        message: `出参不可信：${g.kind}/${g.code}`,
        evidence: g.detail || g.hint,
      });
    }

    if (e.kind === 'decide' && /不存在的工具/.test(e.text || '')) {
      push({ seq: e.seq, where: e.text, cause: CAUSE.PLAN_DRIFT, message: e.text });
    }
    // 被主干拦下来的规划跑偏也要记 —— 拦住了不等于没发生，
    // 它说明模型的倾向有问题，是需要修 prompt / 收紧工具集的地方。
    if (e.kind === 'decide' && /全量域，剔除/.test(e.text || '')) {
      push({
        seq: e.seq, where: e.where || 'full_scan', cause: CAUSE.PLAN_DRIFT,
        message: e.text, evidence: '已由主干纠正，但说明模型倾向于擅自缩小范围',
      });
    }

    // 循环检测：同一工具 + 同一参数签名，出现超过 2 次
    if (e.kind === 'tool_args') {
      const sig = e.tool + '|' + JSON.stringify(e.args);
      seenCalls.set(sig, (seenCalls.get(sig) || 0) + 1);
      if (seenCalls.get(sig) === 3) {
        push({
          seq: e.seq, where: e.tool, cause: CAUSE.LOOP,
          message: `同一工具同一参数被调了 3 次：${e.tool}`,
          evidence: JSON.stringify(e.args).slice(0, 120),
        });
      }
    }
  }

  return findings;
}

// 归因：先看错误发生在哪个阶段，再看文案。
//
// 之前只靠中文字符串包含来猜，结果 10 个真实场景里 6 个被归成"工具坏"：
//   拆域失败/拆域不合格 → 工具坏（修法：去修工具）→ 但工具根本没坏，是模型拆错了
//   规划参数缺失        → 工具坏（同上）
//   没有任何域产出结果  → 工具坏（这压根是后果，不是原因）
// 按错误修法去改，改一晚上也改不好 —— 因为错的地方根本不在那儿。
//
// 而 trace 里本来就有稳定的 where 字段（stage0 / stage1:xx / stage4 / orchestrator），
// 那是代码自己写进去的，不会因为改一句文案就变。名字是谁的事就该由谁定：
// 阶段由代码定，就不该让归因器去猜。
// 返回 null = 这条不该进归因（是后果不是原因）。
function causeOfEvent(e) {
  const msg = (e && e.message) || '';
  const where = (e && e.where) || '';

  // 1. 通道类永远最先判，不看阶段。换 key 这件事不能等
  if (/HARNESS_BUSY|exit=5\b/.test(msg)) return CAUSE.HARNESS_BUSY;
  if (/AUTH|401|403|MISSING_CREDENTIAL|SPAWN_FAIL|DSH_NOT_FOUND|ECONN|ENOTFOUND|invalid.*key/i.test(msg)) {
    return CAUSE.CHANNEL;
  }
  if (/NO_FINAL_EVENT/.test(msg)) return CAUSE.CHANNEL;   // harness 没吐 final，不是模型想错
  if (/TIMEOUT|超时|ETIMEDOUT/i.test(msg)) return CAUSE.TIMEOUT;

  // 2. 按阶段判
  if (where === 'stage0') {
    // 拆域出了不合格的域 = 规划跑偏（修法：收紧拆域规则）
    if (/JUNK_DOMAIN|TOO_MANY_DOMAINS|DUP_ID|BAD_ID|BAD_DOMAIN_ITEM|NO_DONE_CRITERIA|WEAK_DONE_CRITERIA|WEAK_QUESTION|EMPTY_DOMAINS|NO_DOMAINS/.test(msg)) {
      return CAUSE.PLAN_DRIFT;
    }
    // 其余（没拿到可用 JSON、模型没回应）= 模型输出不可用
    return CAUSE.MODEL_BAD;
  }
  if (/^stage1/.test(where)) {
    if (/不存在的工具/.test(msg)) return CAUSE.PLAN_DRIFT;
    if (/BAD_JSON|MISSING|TYPE|ENUM|TOO_SHORT|PATTERN|ITEM_TYPE|ARGS_NOT_OBJECT|EMPTY_TEXT|MOCK_EXHAUSTED/.test(msg)) {
      return CAUSE.MODEL_BAD;
    }
    return CAUSE.PLAN_DRIFT;
  }
  if (where === 'stage4') {
    // 这条是"前面都失败"的连坐，原因已经各自记过了。
    // 把它算成任何一种原因都会给出一条错误的修法。
    if (/没有任何域产出可信结果/.test(msg)) return null;
    return CAUSE.MODEL_BAD;
  }
  if (where === 'orchestrator') return CAUSE.TOOL_BROKEN;

  // 3. 没有阶段标记的来源，才退回按文案判
  if (/JSON|解析/.test(msg)) return CAUSE.MODEL_BAD;
  if (/不存在/.test(msg)) return CAUSE.PLAN_DRIFT;
  return CAUSE.TOOL_BROKEN;
}

// ---------- 渲染：一眼能分的那个视图 ----------
export function renderReplay(runDir, opts = {}) {
  const events = readTrace(runDir);
  const causes = analyze(events);
  const start = events[0]?.meta || {};
  const final = events.find(e => e.kind === 'final');
  const usage = final?.usage || { prompt: 0, completion: 0, calls: 0 };

  const L = [];
  const bar = '═'.repeat(72);
  L.push('');
  L.push(bar);
  L.push(`链路回放  ${path.basename(runDir)}`);
  L.push(bar);
  L.push(`任务  ${start.goal || '?'}`);
  L.push(`目标  ${start.target || '?'}`);
  L.push(`模式  ${start.mode || '?'}`);
  L.push(`事件  ${events.length} 步 ｜ 模型调用 ${usage.calls} 次 ｜ token 入 ${usage.prompt} 出 ${usage.completion} ｜ 合计 ${usage.prompt + usage.completion}`);
  L.push('');

  // 归因汇总放最前面 —— 这是"一眼"的位置
  if (causes.length) {
    L.push('归因（按原因分组）');
    L.push('─'.repeat(72));
    const byCause = new Map();
    for (const c of causes) {
      if (!byCause.has(c.cause)) byCause.set(c.cause, []);
      byCause.get(c.cause).push(c);
    }
    for (const [cause, list] of byCause) {
      L.push(`  ${cause}  ×${list.length}`);
      for (const c of list.slice(0, 4)) {
        L.push(`      step ${c.seq}  ${c.where}`);
        if (c.evidence) L.push(`                  ${String(c.evidence).slice(0, 120)}`);
      }
      if (list.length > 4) L.push(`      …还有 ${list.length - 4} 条`);
    }
    L.push('');
    L.push('  怎么读这张表：');
    L.push('    harness 被占用 → 等另一个跑完再点。这条不是 key 问题，换 key 只会白折腾');
    L.push('    通道故障 → 换 key / 查网络 / 看 harness 是否装好。不要改 prompt，不要改代码');
    L.push('    数据脏   → 去修数据源/查询条件，不要改 prompt');
    L.push('    参数错   → 去修工具 schema 或让模型重新生成参数');
    L.push('    规划跑偏 → 去收紧可用工具集或拆域规则');
    L.push('    工具坏   → 修工具本身');
    L.push('    空结果   → 先分清是条件错还是真没有，别让模型猜');
    L.push('');
  } else {
    L.push('归因  没有失败步骤');
    L.push('');
  }

  // 逐阶段
  L.push('逐阶段');
  L.push('─'.repeat(72));
  for (const e of events) {
    const line = formatEvent(e, opts);
    if (line) L.push(line);
  }

  L.push('');
  L.push(bar);
  if (final) {
    L.push(`结论  ${final.status}`);
    try {
      const rep = JSON.parse(final.text);
      L.push(`判定  ${rep.verdict || '?'}`);
      for (const c of (rep.conclusions || []).slice(0, 6)) L.push(`  · [${c.domain}] ${c.text}`);
      for (const g of (rep.gaps || []).slice(0, 6)) L.push(`  ! ${g}`);
    } catch { L.push(final.text?.slice(0, 300) || ''); }
  }
  L.push(bar);
  L.push('');
  return L.join('\n');
}

function formatEvent(e, opts) {
  const pad = String(e.seq).padStart(3, ' ');
  switch (e.kind) {
    case 'plan': return `  ${pad} ▸ 规划   ${e.text}${e.question ? `  「${e.question}」` : ''}`;
    case 'decide': return `  ${pad} ▸ 决策   ${e.text}`;
    case 'tool_args': return `  ${pad} ▸ 入参   ${e.tool}  ${JSON.stringify(e.args).slice(0, 140)}`;
    case 'guard_in': {
      const g = e.guard || {};
      return `  ${pad} ▸ 入参校验  ${g.ok ? '通过' : `✗ ${g.code} ${g.detail || ''}`}`;
    }
    case 'tool_result': {
      const sm = e.summary || {};
      const desc = sm.type === 'array' ? `数组 ${sm.length} 项` : JSON.stringify(sm).slice(0, 100);
      return `  ${pad} ▸ 返回   ${e.tool}  ${desc}  ${e.durationMs ? e.durationMs + 'ms' : ''}`;
    }
    case 'guard_out': {
      const g = e.guard || {};
      return `  ${pad} ▸ 出参校验  ${g.ok ? `通过（${g.count ?? 1} 项）` : `✗ ${g.kind}/${g.code} ${g.detail || ''}`}`;
    }
    case 'llm':
      return `  ${pad} ▸ 模型   ${e.purpose}  ${e.promptTokens || 0}+${e.completionTokens || 0} tok  ${e.ok ? '' : '✗ ' + e.error}${e.detail ? '  ' + String(e.detail).slice(0, 160) : ''}`;
    case 'error': return `  ${pad} ✗ 错误   [${e.where}] ${String(e.message).slice(0, 160)}`;
    case 'final': return `  ${pad} ▸ 结束   ${e.status}`;
    case 'run_start': return null;
    default: return `  ${pad}   ${e.kind}`;
  }
}

// 对比两次 run：看这次改动是"变好"还是"变坏"
export function diffRuns(dirA, dirB) {
  const a = analyze(readTrace(dirA));
  const b = analyze(readTrace(dirB));
  const key = c => `${c.cause}|${c.where}`;
  const setA = new Set(a.map(key));
  const setB = new Set(b.map(key));

  const L = [];
  L.push(`对比  ${path.basename(dirA)}  →  ${path.basename(dirB)}`);
  L.push(`失败数  ${a.length}  →  ${b.length}  (${b.length - a.length >= 0 ? '+' : ''}${b.length - a.length})`);
  const fixed = [...setA].filter(k => !setB.has(k));
  const broke = [...setB].filter(k => !setA.has(k));
  if (fixed.length) { L.push(''); L.push('修好了：'); fixed.forEach(k => L.push('  - ' + k)); }
  if (broke.length) { L.push(''); L.push('变坏了：'); broke.forEach(k => L.push('  + ' + k)); }
  if (!fixed.length && !broke.length) { L.push(''); L.push('失败集合没有变化'); }
  return L.join('\n');
}
