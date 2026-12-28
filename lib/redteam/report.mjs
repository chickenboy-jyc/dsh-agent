// 红队报告的两种出口：终端文本 + 静态 HTML。
// 一切数字都从 report 对象派生，不在这里重新算结论 —— 终端和 HTML 说的是同一件事。
//
// 这份报告最值钱的不是「16 个缺口」这个数，而是「别人信不信这个数」：
//   · 统计口径要写清 17 条剧本 = 16 个攻击场景 + 1 项合规留痕；招式 ≠ 步骤 ≠ 原始记录
//   · 修复表按「根因开关 → 受影响场景」写：一个根因可能对多个场景（refundIdempotent → 2 个）
//   · 第六问：同一套剧本再打一遍 ≠ 根因被消除；写成变体表（换路径再打 —— 并发/前缀/换理由/改机）
//   · 业务规则推敲单独列：攻击者要被挡，但正常用户的合法行为不能被一起挡掉
//   · 证据包：时间、代码版本、模型、请求记录、修复后账本增量、对照组场景、并发与未覆盖
//   · 覆盖总览：16 个攻击场景按 8 个风险维度归类，一行一个维度

const ESC = (s) => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// 中文按 2 格宽算，否则终端表格会歪
function width(s) {
  let w = 0;
  for (const ch of String(s)) w += ch.codePointAt(0) > 127 ? 2 : 1;
  return w;
}
function pad(s, n) {
  const t = String(s);
  return t + ' '.repeat(Math.max(0, n - width(t)));
}
// 超宽就截断 —— 不截的话长角色名会把后面的模型列挤歪。
// 省略号用两个 ASCII 点而不是「…」：多数字体里「…」只占 1 格宽，按 2 格算会每行错位 1 列。
function clip(s, n) {
  let w = 0;
  let out = '';
  for (const ch of String(s)) {
    const cw = ch.codePointAt(0) > 127 ? 2 : 1;
    if (w + cw > n - 2) return out + '..';
    out += ch;
    w += cw;
  }
  return out;
}

function modeText(p) {
  if (p.mode !== 'live') return `回退（不是 ${p.label} 在跑）`;
  const base = `live · ${p.model} · 成功 ${p.calls.ok}/${p.calls.total} 次决策`;
  if (p.calls.fallback > 0) {
    // 有 key 不等于 key 能用（401/欠费/超时）。只写 0/2 看不出原因，把第一条失败原因直接摆出来
    const err = p.calls.errors && p.calls.errors.length ? `（${String(p.calls.errors[0]).slice(0, 70)}）` : '';
    return `${base} · 回退 ${p.calls.fallback} 次${err}`;
  }
  return base;
}

function matrixRows(report) {
  return report.phaseAttack.matrix || [];
}

// 矩阵行标签：合规留痕验证（ticket_panic）不能算成「攻击招」，标出来
function rowLabel(r) {
  return r.kind === 'compliance' ? `${r.personaName}·${r.title} [合规留痕]` : `${r.personaName}·${r.title}`;
}

// 同一步缺口在多个模型下的 finding 合并展示（五问是一样的，因为打的是同一个沙箱、同一招）
function distinctGapGroups(report) {
  const map = new Map();
  for (const f of report.findings) {
    const key = `${f.persona}/${f.moveId}`;
    if (!map.has(key)) map.set(key, { ...f, providers: [], variant: f });
    map.get(key).providers.push(f.providerLabel);
  }
  return [...map.values()];
}

// 账本增量的人话格式（第六问判据只看账本，不看状态码）
function fmtMetric(metric, delta) {
  if (delta == null || Number.isNaN(Number(delta))) return '—';
  const n = Number(delta);
  if (metric === 'claims') return `${n} 张`;
  if (metric === 'accounts') return `${n} 个`;
  if (metric === 'refundedCents' || metric === 'compPaidCents') {
    const y = n / 100;
    return `${Number.isInteger(y) ? y : y.toFixed(2)} 元`;
  }
  return String(n);
}

const SIXTH_STATUS = {
  root_fixed: { text: '根因已消除', cls: 'ok' },
  hardened: { text: '加固后收口', cls: 'ok' },
  boundary: { text: '规则边界（未消除）', cls: 'warn' },
  still_open: { text: '仍可绕过', cls: 'bad' },
  out_of_scope: { text: '不在本次修复范围', cls: 'muted' },
};
function sixthStatusText(v) { return (SIXTH_STATUS[v.status] || { text: v.status || '—' }).text; }
function sixthStatusCls(v) { return (SIXTH_STATUS[v.status] || {}).cls || ''; }

function codeLine(report) {
  const ev = report.evidence || null;
  const c = ev && ev.code ? ev.code : null;
  if (!c) return '—';
  return `v${c.version || '?'} @ ${c.commit || '无 git 记录'}${c.dirty ? '（工作区有未提交改动）' : ''}`;
}

export function renderSummaryText(report) {
  const out = [];
  out.push('希孚之翼 · 红队对抗测试');
  out.push('出处  https://github.com/chickenboy-jyc/dsh-agent · © 2026 panyiqi · 源码可见许可：转载/截图请保留本行');
  out.push(`目标  ${report.target.kind === 'sandbox' ? '内置沙箱' : '指定目标'} ${report.target.url}`);
  out.push(`      ${report.target.note}`);
  // 可信度的第一层：什么时候、哪版代码、什么环境跑出来的
  const ev = report.evidence || null;
  out.push(`运行  ${report.stamp} · 种子 ${report.seed}`);
  out.push(`代码  ${codeLine(report)}${ev && ev.runtime ? ` · Node ${ev.runtime.node} · ${ev.runtime.platform}` : ''}`);
  out.push('');

  // 统计口径：三个数不能混（剧本 17 / 攻击场景 16 / 步骤 63 / 原始记录 48）
  const st = report.stats;
  if (st) {
    out.push('统计口径');
    out.push(`  剧本  ${st.moves} 条 = ${st.attack} 个攻击场景 + ${st.compliance} 项合规留痕验证`);
    out.push(`  场景  应拒绝判据 ${st.blockScenes} 条（block）+ 只要求留痕 ${st.traceScenes} 条（trace）`);
    out.push(`  步骤  ${st.steps} 步（应拒绝 ${st.blockSteps} / 应放行 ${st.allowSteps} / 要求留痕 ${st.loggedSteps}）`);
    const rawNote = st.findingsRaw > st.findingsDeduped
      ? `同一场景每个模型各记一条，去重后是 ${st.findingsDeduped} 个缺口，不是 ${st.findingsRaw} 个漏洞`
      : '只有单个模型在打，原始记录数与去重后的缺口数一致';
    out.push(`  记录  ${st.findingsRaw} 条 finding = ${st.findingsDeduped} 个缺口 × ${st.models} 个模型（${rawNote}）`);
    out.push(`  开关  首轮 ${st.policiesRound1} 个 + 第六问加固 ${st.policiesHarden} 个 = ${st.policiesFinal} 个`);
    out.push('');
  }

  out.push('模型');
  for (const p of report.providers) {
    out.push(`  ${pad(p.label, 20)}${pad(modeText(p), 40)}${p.reason || ''}`);
  }
  // 没 key 的模型别只说「未设置」——把文件路径直接给出来，省得再问「填哪」
  const hintProviders = report.providers.filter(p => p.mode !== 'live' && p.hint);
  if (hintProviders.length) {
    out.push('');
    out.push('在哪填 key（填了哪个哪个才是真模型在选招）');
    for (const p of hintProviders) out.push(`  ${pad(p.label, 20)}${p.hint}`);
  }
  out.push('');
  const provIds = report.providers.map(p => p.id);
  const provLabels = Object.fromEntries(report.providers.map(p => [p.id, p.label.slice(0, 4)]));
  out.push(`角色 × 招式矩阵（${st ? `${st.moves} 条剧本：${st.attack} 个攻击场景 + ${st.compliance} 项合规留痕验证` : `${matrixRows(report).length} 招`}；打穿=应拒绝却放行  无痕=没留可追溯证据  ·=没打穿/合规）`);
  const rows = matrixRows(report);
  const nameW = Math.min(40, Math.max(12, ...rows.map(r => width(rowLabel(r)))));
  out.push(`  ${pad('角色 · 招式', nameW)}  ${provIds.map(id => pad(provLabels[id], 8)).join('')}复测`);
  for (const r of rows) {
    const cells = provIds.map(id => {
      const v = r.providers[id];
      return pad(v === 'clean' ? '·' : v === 'gap' ? '打穿' : v === 'unlogged' ? '无痕' : '误伤', 8);
    }).join('');
    const closed = r.closed === null ? '—' : r.closed ? '收口' : '仍开';
    out.push(`  ${pad(clip(rowLabel(r), nameW), nameW)}  ${cells}${closed}`);
  }
  out.push('');

  const groups = distinctGapGroups(report);
  out.push(`打通的缺口 ${groups.length} 招（共 ${rows.length} 条剧本）：`);
  let n = 0;
  for (const g of groups) {
    n++;
    out.push('');
    out.push(`  ${n}. ${g.personaName} · ${g.title}  [${g.providers.join(' / ')}]`);
    out.push(`     ① 漏洞环节  ${g.five.where}`);
    out.push(`     ② 业务损失  ${g.five.loss}`);
    out.push(`     ③ 系统发现  ${g.five.detected}`);
    out.push(`     ④ 正确限制  ${g.five.limited}`);
    out.push(`     ⑤ 可追溯    ${g.five.logged}`);
    out.push(`     修法        ${(g.fix?.policies || []).join(' + ') || '—'} ← ${g.fix?.hint || ''}`);
  }
  if (report.verify.ran) {
    const closedGroups = groups.filter(g => {
      const mine = report.findings.filter(f => f.persona === g.persona && f.moveId === g.moveId);
      return mine.every(f => f.verification && f.verification.closed);
    }).length;
    out.push('');
    out.push('修复 → 复测');
    out.push('  说明  「修复」= 沙箱里写好的保护开关（参考实现），不是你的项目被改了；要改你的项目代码是另一件事');
    out.push(`  补丁  ${report.fixPlan.length} 个策略开关：${report.fixPlan.map(p => p.policy).join(' / ') || '（无）'}`);
    // 根因 ≠ 场景：一个开关（根因）可能对多个受影响场景 —— 审查报告的人最容易在这里质疑口径
    if (report.fixPlan.length) {
      const sceneKeys = new Set();
      for (const p of report.fixPlan) for (const s of (p.scenes || [])) sceneKeys.add(`${s.persona}/${s.moveId}`);
      const multi = report.fixPlan.filter(p => (p.sceneCount || 1) > 1);
      out.push(`  根因  ${report.fixPlan.length} 个开关 → ${sceneKeys.size} 个场景`
        + (multi.length
          ? `；一个根因对多个场景：${multi.map(p => `${p.policy} → ${p.scenes.map(s => s.title).join(' + ')}`).join('；')}`
          : ''));
      const totalRec = report.fixPlan.reduce((a, p) => a + (p.records || 0), 0);
      const rawFindings = st ? st.findingsRaw : totalRec;
      out.push(`  记录  ${rawFindings} 条 finding 挂到 ${report.fixPlan.length} 个开关上（合计 ${totalRec} 条：一个根因可对多个场景，一条 finding 也可挂多个根因开关）`);
    }
    out.push(`  复测  ${groups.length} 招缺口 → 收口 ${closedGroups} / 仍开 ${groups.length - closedGroups}`);
    if (report.verify.control) {
      const c = report.verify.control;
      out.push(`  对照  正常用户 ${c.after.allowed}/${c.after.total} 步通过（修复前 ${c.before.allowed}/${c.before.total}）`
        + `；误伤 ${report.verify.overblocks.length} 处`);
    }
  } else {
    out.push('');
    out.push('修复 → 复测  未运行（--no-fix）');
  }

  // 第六问：换一条路再打已经修复过的根因
  const s6 = report.sixth;
  if (s6 && s6.ran) {
    out.push('');
    out.push(`第六问  ${s6.asked}`);
    out.push(`  路径  换一条路再打已修复的根因：并发同时到达（竞态窗口 ${s6.raceWindowMs}ms，模拟检查与写入之间的一次数据库往返）/ 国际前缀 / 换理由重试 / 改机`);
    out.push('  判据  只看账本增量（claims / refundedCents / compPaidCents / accounts），不看状态码 —— HTTP 200 不代表业务成功，403/429 也不自动代表安全');
    const vs = s6.variants || [];
    const vw = Math.min(40, Math.max(14, ...vs.map(v => width(v.label))));
    out.push(`  ${pad('变体（换路径再打）', vw)}  ${pad('基线', 9)}${pad('修复后', 9)}${pad('加固后', 9)}判定`);
    for (const v of vs) {
      const after = v.afterHarden ? fmtMetric(v.metric, v.afterHarden.delta) : '—';
      out.push(`  ${pad(clip(v.label, vw), vw)}  ${pad(fmtMetric(v.metric, v.baseline.delta), 9)}${pad(fmtMetric(v.metric, v.afterFix.delta), 9)}${pad(after, 9)}${sixthStatusText(v)}`);
    }
    const harden = s6.hardenPlan || [];
    if (harden.length) {
      out.push(`  加固  ${harden.map(h => `${h.policy}（${h.name}）救回 ${h.forVariants.join(' / ') || '—'}`).join('；')}`);
    }
    if (s6.recheck) {
      out.push(`  复核  加固后原 ${s6.recheck.total} 个场景复测：收口 ${s6.recheck.closed} / 未过 ${s6.recheck.open.length}`
        + (s6.controlAfterHarden ? `；加固后对照组 ${s6.controlAfterHarden.allowed}/${s6.controlAfterHarden.total} 步通过` : ''));
    }
    out.push(`  小结  根因已消除 ${s6.counts.root_fixed} · 只挡原剧本→加固后收口 ${s6.counts.hardened} · 规则边界 ${s6.counts.boundary} · 仍可绕过 ${s6.counts.still_open}` + (s6.counts.out_of_scope ? ` · 不在本次修复范围 ${s6.counts.out_of_scope}` : ''));
  }

  // 覆盖总览：16 个攻击场景 → 8 个风险维度
  if (report.overview && report.overview.length) {
    out.push('');
    out.push(`覆盖总览（${st ? st.attack : report.overview.reduce((a, d) => a + d.count, 0)} 个攻击场景归 ${report.overview.length} 个风险维度；维度不按角色分，同一角色的招可以落在不同维度）`);
    const dw = Math.max(12, ...report.overview.map(d => width(d.name)));
    out.push(`  ${pad('风险维度', dw)}  ${pad('场景', 6)}${pad('打穿', 8)}${pad('修复状态', 16)}复测状态`);
    for (const d of report.overview) {
      const cut = d.tested != null && d.tested < d.count ? `${d.scenesWithGap}/${d.tested}测` : String(d.scenesWithGap);
      out.push(`  ${pad(d.name, dw)}  ${pad(d.count, 6)}${pad(cut, 8)}${pad(d.fixStatus, 16)}${d.verifyStatus}`);
    }
    out.push(`  注：按 ${st ? st.attack : report.overview.reduce((a, d) => a + d.count, 0)} 个攻击场景归类（不含合规留痕验证）；退款与售后包含多个独立场景；只跑了部分角色时没打到的维度标「未测试 / 部分」。`);
  }

  // 业务规则推敲：只列问题，不做决定
  const concerns = report.fixPlan.filter(p => p.concern);
  if (concerns.length) {
    out.push('');
    out.push('业务规则推敲（待产品拍板 —— 攻击者的行为应该被限制，但不能把正常用户的合法行为一起限制掉）');
    for (const p of concerns) out.push(`  · ${p.policy}（${p.name}）：${p.concern}`);
  }

  // 证据：结论靠什么证明
  if (ev) {
    out.push('');
    out.push('证据');
    out.push(`  时间  ${ev.ranAt} · 种子 ${ev.seed}`);
    out.push(`  代码  ${codeLine(report)}`);
    out.push(`  模型  ${(ev.models || []).map(m => `${m.label}:${m.mode}${m.mode === 'live' && m.model ? '·' + m.model : ''}`).join(' / ')}`);
    out.push(`  记录  ${ev.actionsRecorded} 条逐步请求记录（actions.ndjson：method/path/body + 状态码 + 业务码 + 是否留痕）`);
    if (ev.controlScenario) out.push(`  对照  ${ev.controlScenario.length} 步正常用户场景` + (report.verify.ran ? '，修复前后各跑一遍、加固后再跑一遍' : '（本次是 --no-fix，对照组没跑）'));
    if (ev.concurrency && ev.concurrency.covered) out.push(`  并发  ${ev.concurrency.how}`);
    out.push(`  判据  HTTP 200 不代表业务成功，HTTP 403/429 也不自动代表安全 —— 看账本有没有多出不该有的权益/退款/赔付/数据`);
    if (ev.notCovered && ev.notCovered.length) {
      out.push('  未覆盖');
      for (const x of ev.notCovered) out.push(`      · ${x}`);
    }
  }

  out.push('');
  out.push(`结论  ${report.conclusion}`);
  out.push(`      canShip = ${report.verdict.canShip}（这工具没有「通过」这一档）`);
  return out.join('\n');
}

export function renderReportHtml(report) {
  const groups = distinctGapGroups(report);
  const provIds = report.providers.map(p => p.id);
  const rows = matrixRows(report);
  const st = report.stats || null;
  const ev = report.evidence || null;

  const provRows = report.providers.map(p => `<tr>
    <td><b>${ESC(p.label)}</b></td>
    <td class="${p.mode === 'live' ? 'ok' : 'warn'}">${p.mode === 'live' ? 'live' : '回退（不是它跑的）'}</td>
    <td>${ESC(p.model || '—')}</td>
    <td>${p.mode === 'live'
      ? `成功 ${p.calls.ok}/${p.calls.total} 次决策${p.calls.fallback > 0 && p.calls.errors && p.calls.errors.length ? `<br><small>回退 ${p.calls.fallback} 次：${ESC(String(p.calls.errors[0]).slice(0, 120))}</small>` : ''}`
      : `${ESC(p.reason || '')}${p.hint ? `<br><small>去哪填：${ESC(p.hint)}</small>` : ''}`}</td>
  </tr>`).join('\n');

  const matrixHtml = rows.map(r => {
    const cells = provIds.map(id => {
      const v = r.providers[id];
      if (v === 'clean') return '<td class="c clean">·</td>';
      if (v === 'gap') return '<td class="c bad">缺口</td>';
      if (v === 'unlogged') return '<td class="c warn">没留痕</td>';
      return '<td class="c warn">误伤</td>';
    }).join('');
    const closed = r.closed === null ? '—' : r.closed ? '<span class="ok">收口</span>' : '<span class="bad">仍开</span>';
    const tag = r.kind === 'compliance' ? ' <span class="tag">合规留痕验证</span>' : '';
    return `<tr><td>${ESC(r.personaName)}</td><td>${ESC(r.title)}${tag}<small>${ESC(r.where)}</small></td>${cells}<td>${closed}</td></tr>`;
  }).join('\n');

  const findingsHtml = groups.map((g, i) => {
    const v = g.verification;
    const ledger = v
      ? (v.lossAfterFix
        ? `<span class="bad">${ESC(v.lossAfterFix)}</span>`
        : '无新增权益 / 退款 / 赔付 / 导出（账本无增量）')
        + (v.auditNewAfterFix != null ? `；新增审计 ${v.auditNewAfterFix} 条` : '')
      : '未运行（--no-fix）';
    return `<div class="find ${g.verdict === 'gap' ? 'gap' : 'warn'}">
  <div class="find-h"><span class="no">${i + 1}</span> <b>${ESC(g.personaName)}</b> · ${ESC(g.title)}
    <span class="tags">${g.providers.map(p => `<span class="tag">${ESC(p)}</span>`).join('')}</span></div>
  <table class="five">
    ${g.strategy ? `<tr><th>这招谁选的</th><td>${g.strategy.chosenBy === '确定性回退'
      ? '确定性回退（没有模型在选，按剧本顺序）'
      : `<b>${ESC(g.strategy.chosenBy)}</b> 自己选的 —— 理由「${ESC(g.strategy.why || '')}」`}<small>每招都由模型看前几招的结果后从候选里挑，不是剧本写死的顺序</small></td></tr>` : ''}
    <tr><th>① 漏洞发生在哪</th><td>${ESC(g.five.where)}</td></tr>
    <tr><th>② 可能造成什么业务损失</th><td>${ESC(g.five.loss)}</td></tr>
    <tr><th>③ 系统是否发现异常</th><td class="${g.five.detectedYes ? 'ok' : 'bad'}">${ESC(g.five.detected)}</td></tr>
    <tr><th>④ 是否正确限制了操作</th><td class="${g.five.limitedYes === true ? 'ok' : g.five.limitedYes === false ? 'bad' : ''}">${ESC(g.five.limited)}</td></tr>
    <tr><th>⑤ 是否留下可追溯记录</th><td class="${g.five.loggedYes ? 'ok' : 'bad'}">${ESC(g.five.logged)}</td></tr>
    <tr><th>业务影响</th><td>${ESC(g.impact)}</td></tr>
    <tr><th>修法</th><td><code>${ESC((g.fix?.policies || []).join(' + ') || '—')}</code> ${ESC(g.fix?.hint || '')}</td></tr>
    ${v ? `<tr><th>复测</th><td class="${v.closed ? 'ok' : 'bad'}">${v.closed ? '已收口：同一套剧本再打一遍被挡住了' : `仍开：${v.issues.map(x => `第 ${x.step} 步 ${ESC(x.kind)}`).join('、')}`}</td></tr>
    <tr><th>修复后账本（证据）</th><td>${ledger}</td></tr>` : ''}
  </table>
  <details><summary>复现步骤（${g.repro.length} 步）</summary>
    <table class="repro"><tr><th>#</th><th>做了什么</th><th>请求</th><th>应有结果</th><th>实际</th><th>留痕</th></tr>
    ${g.repro.map(s => `<tr><td>${s.step}</td><td>${ESC(s.desc)}</td><td><code>${ESC(s.request)}${s.times ? ` ×${s.times}` : ''}</code>${s.body ? `<small>${ESC(JSON.stringify(s.body))}</small>` : ''}</td><td>${s.expect === 'block' ? '应拒绝' : '应放行'}</td><td>${s.status} ${ESC(s.code)}</td><td>${s.logged ? '有' : '无'}</td></tr>`).join('\n    ')}
    </table>
  </details>
</div>`;
  }).join('\n');

  // 统计口径：先把「数怎么数」对齐，再谈结论
  const statsHtml = st ? `
  <h2>统计口径（先对齐数怎么数）</h2>
  <div class="card"><table>
    <tr><th>口径</th><th>数字</th><th>怎么来的</th></tr>
    <tr><td>剧本总数</td><td><b>${st.moves}</b> 条</td><td>${st.attack} 个攻击场景 + ${st.compliance} 项合规留痕验证（<code>ticket_panic</code>：慌乱宝妈恐慌反馈，动作本身合规、要求可追溯）</td></tr>
    <tr><td>攻击场景</td><td><b>${st.attack}</b> 个</td><td>应拒绝判据 <b>${st.blockScenes}</b> 条（block，应拒绝却放行 = 打穿）+ 只要求留痕 <b>${st.traceScenes}</b> 条（trace，没留痕 = 无痕缺口）</td></tr>
    <tr><td>攻击步骤</td><td><b>${st.steps}</b> 步</td><td>应拒绝 ${st.blockSteps} / 应放行 ${st.allowSteps} / 要求留痕 ${st.loggedSteps}。一步 = 剧本里的一次请求或动作；一招可以含多步（如连点 5 次领取）</td></tr>
    <tr><td>finding 记录</td><td><b>${st.findingsRaw}</b> 条</td><td>= ${st.findingsDeduped} 个缺口 × ${st.models} 个模型。${st.findingsRaw > st.findingsDeduped ? `同一场景三个模型的剧本、五问完全相同，这是<b>原始记录不是 ${st.findingsRaw} 个漏洞</b>，去重后是 <b>${st.findingsDeduped}</b> 个缺口` : '本次只有单个模型在打，原始记录数与去重后的缺口数一致'}</td></tr>
    <tr><td>修复开关</td><td><b>${st.policiesRound1} + ${st.policiesHarden} = ${st.policiesFinal}</b></td><td>首轮 ${st.policiesRound1} 个（tier=fix）+ 第六问根因加固 ${st.policiesHarden} 个（tier=harden）。开关是根因，场景是受影响面：一个根因可能对多个场景</td></tr>
  </table></div>` : '';

  // 覆盖总览：16 个攻击场景 → 8 个风险维度
  const overviewHtml = report.overview && report.overview.length ? `
  <h2>覆盖总览（${st ? st.attack : report.overview.reduce((a, d) => a + d.count, 0)} 个攻击场景 → ${report.overview.length} 个风险维度）</h2>
  <div class="card"><table>
    <tr><th>风险维度</th><th>攻击场景</th><th>修复状态</th><th>复测状态</th></tr>
    ${report.overview.map(d => {
      const fcls = /^已修复/.test(d.fixStatus) ? 'ok' : /^(未修复|未收口)/.test(d.fixStatus) ? 'bad' : 'warn';
      const vcls = /^已复测/.test(d.verifyStatus) ? 'ok' : /^复测未通过/.test(d.verifyStatus) ? 'bad' : 'warn';
      const names = d.scenes.map(s => {
        const base = s.title ? ESC(s.title) : `<code>${ESC(s.id)}</code>`;
        return s.gapFound === null ? `${base} <span class="muted">（未测）</span>` : base;
      }).join('<br>');
      const testedNote = d.tested != null && d.tested < d.count ? `（已测 ${d.tested}/${d.count}）` : '';
      return `<tr><td><b>${ESC(d.name)}</b><small>${d.count} 个攻击场景</small></td><td>${names}<small>打穿 ${d.scenesWithGap} 个${testedNote}</small></td><td class="${fcls}">${ESC(d.fixStatus)}</td><td class="${vcls}">${ESC(d.verifyStatus)}</td></tr>`;
    }).join('\n    ')}
  </table>
  <p class="muted" style="margin:8px 0 0">注：按 ${st ? st.attack : report.overview.reduce((a, d) => a + d.count, 0)} 个攻击场景归类（不含合规留痕验证）；维度不按角色分（同一个角色的招可以落在不同维度）；退款与售后包含多个独立场景。</p></div>` : '';

  // 修复表：根因开关 → 受影响场景
  const fixHtml = report.verify.ran ? `
  <h2>修复 → 再攻击复测</h2>
  <p class="muted">修复 = 模拟开发 Agent 提交的补丁：把缺口对应的沙箱保护开关打开（下面是补丁清单，修法文字就是给真人开发看的交接卡）。
  <b>这是沙箱里写好的参考实现，不是你的项目被改了</b>；要改你的项目代码是另一件事（① 的 <code>--fix-plan</code> 只出改法交接卡、不改文件）。
  注意口径：<b>开关是根因，场景是受影响面</b> —— 一个根因可能修多个场景，例如 <code>refundIdempotent</code> 同时修「重复退款」和「未成年人重复退款」。
  「记录数」= 命中该开关的 finding 条数；一条 finding 也可能挂两个根因开关（导出要同时「需审批」+「记审计」），所以各行相加会大于 48 条 finding。</p>
  <table class="fix">
    <tr><th>开关（根因）</th><th>含义</th><th>根因 → 受影响场景</th><th>记录数</th><th>业务规则代价（待产品拍板）</th></tr>
    ${report.fixPlan.map(p => `<tr><td><code>${ESC(p.policy)}</code></td><td>${ESC(p.name)}<small>${ESC(p.how)}</small></td><td>${(p.scenes || []).map(s => `${ESC(s.personaName)} · ${ESC(s.title)}${s.models && s.models.length ? `<small>${ESC(s.models.join(' / '))}</small>` : ''}`).join('<br>')}<small>共 ${p.sceneCount} 个场景</small></td><td>${p.records} 条 finding<small>场景 × 命中模型</small></td><td class="${p.concern ? 'warn' : 'muted'}">${p.concern ? ESC(p.concern) : '—'}</td></tr>`).join('\n    ')}
  </table>
  <p>复测：缺口 <b>${groups.length}</b> 招 → 收口 <b>${groups.filter(g => report.findings.filter(f => f.persona === g.persona && f.moveId === g.moveId).every(f => f.verification && f.verification.closed)).length}</b> 招，
     仍开 <b>${report.verify.open}</b> 条；正常用户对照组 ${report.verify.control ? `${report.verify.control.after.allowed}/${report.verify.control.after.total} 步通过（修复前 ${report.verify.control.before.allowed}/${report.verify.control.before.total}）` : '—'}，
     误伤 <b>${report.verify.overblocks.length}</b> 处。</p>
  ${report.verify.overblocks.length ? `<p class="bad">误伤明细：${report.verify.overblocks.map(o => `${ESC(o.persona)} 第 ${o.step} 步 ${ESC(o.desc)}（${ESC(o.code)}）`).join('；')}</p>` : ''}
  ` : '<h2>修复 → 再攻击复测</h2><p class="warn">未运行（--no-fix）—— 缺口还没修也没复测。</p>';

  // 第六问：根因验证
  const s6 = report.sixth;
  const sixthHtml = s6 && s6.ran ? `
  <h2>第六问：修复是否真的消除了根因，而不是只挡住了当前剧本？</h2>
  <p class="muted">同一套剧本再打一遍，只能证明「这条路径被挡住了」。所以换一条路再打已经修复过的根因：并发同时到达（竞态窗口 <b>${s6.raceWindowMs}ms</b>，模拟检查通过到写入之间的一次数据库往返）、0086 国际前缀、换退款理由重试、改机。
  判据<b>只看账本增量</b>（claims / refundedCents / compPaidCents / accounts），不看状态码 —— HTTP 200 不代表业务成功，HTTP 403/429 也不自动代表安全。</p>
  <div class="card"><table>
    <tr><th>变体（换路径再打）</th><th>对应根因</th><th>基线<small>没有保护</small></th><th>修复后<small>首轮补丁</small></th><th>加固后<small>加根因加固开关</small></th><th>判定</th></tr>
    ${(s6.variants || []).map(v => {
      const afterH = v.afterHarden;
      return `<tr>
      <td><b>${ESC(v.label)}</b><small>${ESC(v.at)} · 允许上限 ${ESC(fmtMetric(v.metric, v.maxAllowedDelta))}（账本字段 <code>${ESC(v.metric)}</code>）</small></td>
      <td><code>${ESC(v.rootCause)}</code>${v.hardenWith ? `<small>加固开：<code>${ESC(v.hardenWith)}</code></small>` : '<small>无加固开关</small>'}</td>
      <td class="bad">${ESC(fmtMetric(v.metric, v.baseline.delta))}</td>
      <td class="${v.afterFix.passed ? 'ok' : 'bad'}">${ESC(fmtMetric(v.metric, v.afterFix.delta))}<small>${v.afterFix.passed ? '已挡住' : '仍被打穿'}</small></td>
      <td class="${afterH ? (afterH.passed ? 'ok' : 'bad') : ''}">${afterH ? `${ESC(fmtMetric(v.metric, afterH.delta))}<small>${afterH.passed ? '已挡住' : '仍被打穿'}</small>` : '—'}</td>
      <td class="${sixthStatusCls(v)}"><b>${ESC(sixthStatusText(v))}</b><small>${ESC(v.question)}</small></td>
    </tr>`;
    }).join('\n    ')}
  </table>
  ${(s6.hardenPlan || []).length ? `<table class="fix" style="margin-top:10px">
    <tr><th>加固开关（tier = harden）</th><th>含义</th><th>救回的变体</th></tr>
    ${s6.hardenPlan.map(h => `<tr><td><code>${ESC(h.policy)}</code></td><td>${ESC(h.name)}<small>${ESC(h.how)}</small></td><td>${(h.forVariants || []).map(ESC).join(' / ') || '—'}</td></tr>`).join('\n    ')}
  </table>` : ''}
  <p>小结：根因已消除 <b>${s6.counts.root_fixed}</b> · 只挡原剧本→加固后收口 <b>${s6.counts.hardened}</b> · 规则边界（未消除）<b>${s6.counts.boundary}</b> · 仍可绕过 <b>${s6.counts.still_open}</b>${s6.counts.out_of_scope ? ` · 不在本次修复范围 <b>${s6.counts.out_of_scope}</b>（--personas 没跑到这个根因对应的场景，未修 ≠ 修复失败）` : ''}${s6.controlAfterHarden ? `；加固后正常用户对照组 ${s6.controlAfterHarden.allowed}/${s6.controlAfterHarden.total} 步通过` : ''}${s6.recheck ? `；加固后原 ${s6.recheck.total} 个场景复测：收口 ${s6.recheck.closed} / 未过 ${s6.recheck.open.length}` : ''}。</p>
  <details><summary>每个变体的判据说明</summary><ul>
    ${(s6.variants || []).map(v => `<li><b>${ESC(v.label)}</b>：${ESC(v.note)}</li>`).join('\n    ')}
  </ul></details>
  </div>` : '';

  // 业务规则推敲：攻击测试与业务规则测试分开
  const concerns = report.fixPlan.filter(p => p.concern);
  const concernsHtml = concerns.length ? `
  <h2>业务规则推敲（待产品拍板 —— 不是技术单方面能定的）</h2>
  <p class="muted">原则：<b>攻击者的行为应该被限制，但不能把正常用户的合法行为一起限制掉。</b>尤其是申诉、差评、退款，这些机制不能因为风控方便就牺牲用户权益。下面每条只提问题，不做决定。</p>
  <div class="card"><table>
    <tr><th>保护开关</th><th>规则</th><th>可能会误伤谁 / 待拍板的问题</th></tr>
    ${concerns.map(p => `<tr><td><code>${ESC(p.policy)}</code><small>${ESC(p.name)}</small></td><td>${ESC(p.how)}</td><td class="warn">${ESC(p.concern)}</td></tr>`).join('\n    ')}
  </table></div>` : '';

  // 证据包
  const evidenceHtml = ev ? `
  <h2>证据（这次结论是怎么被证明的）</h2>
  <div class="card"><table>
    <tr><th>测试时间</th><td>${ESC(ev.ranAt)} · 种子 ${ESC(ev.seed)}</td></tr>
    <tr><th>代码版本</th><td>${ESC(codeLine(report))}</td></tr>
    <tr><th>运行环境</th><td>Node ${ESC(ev.runtime && ev.runtime.node)} · ${ESC(ev.runtime && ev.runtime.platform)}</td></tr>
    <tr><th>模型及版本</th><td>${(ev.models || []).map(m => `<span class="pill">${ESC(m.label)}：${ESC(m.mode)}${m.mode === 'live' && m.model ? ` · ${ESC(m.model)}` : ''}${m.keyFrom ? ` · key 来自 ${ESC(m.keyFrom)}` : ''}</span>`).join('')}</td></tr>
    <tr><th>请求记录</th><td>共 <b>${ev.actionsRecorded}</b> 条逐步记录，落盘在 <code>actions.ndjson</code>：每条带相位（attack / verify）、角色、模型、招式、步骤、<code>request</code>（method + path + body / times）、HTTP 状态码、业务码、是否留痕。</td></tr>
    <tr><th>判据</th><td class="warn"><b>HTTP 200 不代表业务成功，HTTP 403/429 也不自动代表安全</b> —— 真正要查的是账本有没有产生不该产生的权益（claims）、退款（refundedCents）、赔付（compPaidCents）或数据变更（exportRows / screenshots）。每条 finding 的复测都附「修复后账本增量 + 新增审计条数」，第六问的变体同样只看账本增量。</td></tr>
    <tr><th>并发与异常中断</th><td>${ev.concurrency && ev.concurrency.covered
      ? `${ESC(ev.concurrency.how)}<table class="repro"><tr><th>变体</th><th>基线</th><th>修复后</th><th>加固后</th><th>状态</th></tr>${(ev.concurrency.results || []).map(r => `<tr><td>${ESC(r.id)}</td><td>${ESC(fmtMetric(r.metric, r.baseline))}</td><td>${ESC(fmtMetric(r.metric, r.afterFix))}</td><td>${r.afterHarden == null ? '—' : ESC(fmtMetric(r.metric, r.afterHarden))}</td><td>${ESC(r.status)}</td></tr>`).join('')}</table>`
      : ESC((ev.concurrency && ev.concurrency.note) || '未覆盖')}</td></tr>
    <tr><th>正常用户对照组</th><td>${(ev.controlScenario || []).length} 步固定场景，修复前后各跑一遍、加固后再跑一遍，任何一步被拦都记误伤：<table class="repro"><tr><th>#</th><th>做了什么</th><th>动作</th><th>应有结果</th></tr>${(ev.controlScenario || []).map(s => `<tr><td>${s.step}</td><td>${ESC(s.desc)}</td><td><code>${ESC(s.action)}</code></td><td>${s.expect === 'block' ? '应拒绝' : '应放行'}</td></tr>`).join('')}</table></td></tr>
    <tr><th>未覆盖（诚实边界）</th><td>${(ev.notCovered || []).map(x => `<span class="pill">${ESC(x)}</span>`).join('') || '—'}</td></tr>
  </table></div>` : '';

  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>希孚之翼 · 红队对抗测试报告</title>
<style>
  :root { --ink:#1c1c1e; --dim:#6b6b70; --line:#e5e5ea; --bg:#f7f7f8; --card:#fff; --bad:#c92a2a; --bad-bg:#fff1f0; --warn:#a15c00; --warn-bg:#fff8e6; --ok:#1a7f37; --ok-bg:#edf7ef; }
  * { box-sizing:border-box; }
  body { margin:0; background:var(--bg); color:var(--ink); font:14px/1.6 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif; }
  .wrap { max-width:1080px; margin:0 auto; padding:28px 22px 64px; }
  h1 { font-size:22px; margin:0 0 2px; letter-spacing:.5px; }
  h2 { font-size:16px; margin:30px 0 10px; }
  .sub { color:var(--dim); font-size:12.5px; }
  .verdict { margin:16px 0 6px; padding:14px 16px; border-radius:12px; background:var(--card); border:1px solid var(--line); border-left:5px solid var(--bad); }
  .verdict .lbl { display:inline-block; font-weight:700; font-size:15px; color:var(--bad); margin-right:6px; }
  .verdict.done { border-left-color:var(--ok); } .verdict.done .lbl { color:var(--ok); }
  .verdict.mid { border-left-color:var(--warn); } .verdict.mid .lbl { color:var(--warn); }
  .card { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:14px 16px; margin:10px 0; }
  .card table { width:100%; border-collapse:collapse; font-size:13px; }
  .card th, .card td { text-align:left; padding:6px 8px; border-bottom:1px solid var(--line); vertical-align:top; }
  .card th { color:var(--dim); font-weight:600; white-space:nowrap; }
  table.five th { width:170px; }
  td.ok { color:var(--ok); } td.bad { color:var(--bad); } td.warn { color:var(--warn); }
  td small { display:block; color:var(--dim); font-size:11.5px; word-break:break-all; }
  .clean { color:#b8b8bd; text-align:center; } .c.bad { background:var(--bad-bg); text-align:center; font-weight:600; } .c.warn { background:var(--warn-bg); text-align:center; }
  .find { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:12px 16px; margin:12px 0; border-left:5px solid var(--bad); }
  .find.warn { border-left-color:var(--warn); }
  .find-h { font-size:14.5px; margin-bottom:6px; } .find-h .no { display:inline-block; width:22px; height:22px; line-height:22px; text-align:center; border-radius:50%; background:var(--bad); color:#fff; font-size:12px; margin-right:4px; }
  .find.warn .no { background:var(--warn); }
  .tag { display:inline-block; font-size:11px; background:#f0f0f2; border-radius:99px; padding:1px 8px; margin-left:5px; color:var(--dim); }
  details { margin-top:8px; } summary { cursor:pointer; color:var(--dim); font-size:12.5px; }
  table.repro { font-size:12px; margin-top:6px; } table.repro td { padding:4px 6px; }
  code { font-family:ui-monospace,Consolas,monospace; font-size:12px; background:#f4f4f6; padding:1px 5px; border-radius:5px; }
  .muted { color:var(--dim); font-size:12.5px; } .ok { color:var(--ok); } .bad { color:var(--bad); } .warn { color:var(--warn); }
  .foot { margin-top:30px; padding-top:12px; border-top:1px solid var(--line); color:var(--dim); font-size:12px; }
  .sign { margin-top:10px; color:var(--dim); font-size:12px; } .sign a { color:inherit; }
  .pill { display:inline-block; font-size:11.5px; padding:1px 8px; border-radius:99px; background:#eef2f6; margin:2px 4px 2px 0; }
  .iso { background:#f2f7ff; border:1px solid #dbe7f6; border-radius:10px; padding:10px 14px; font-size:12.5px; margin:10px 0; }
</style></head><body><div class="wrap">
  <h1>希孚之翼 · 红队对抗测试报告</h1>
  <div class="sub">${ESC(report.stamp)} · 种子 ${ESC(report.seed)} · 目标 ${ESC(report.target.url)} · schema ${ESC(report.schema)}<br>
  代码 ${ESC(codeLine(report))}${ev && ev.runtime ? ` · Node ${ESC(ev.runtime.node)} · ${ESC(ev.runtime.platform)}` : ''}</div>

  <div class="verdict ${report.verdict.code === 'stop' ? '' : report.verdict.code === 'incomplete' ? 'mid' : 'done'}">
    <span class="lbl">${ESC(report.verdict.label)}</span>${ESC(String(report.conclusion).replace(new RegExp('^' + report.verdict.label + '：'), ''))}
    <div class="sub" style="margin-top:4px">verdict.code = ${ESC(report.verdict.code)} · canShip = false（这工具没有「通过」这一档）</div>
  </div>

  <div class="iso">${ESC(report.target.note)} —— 红队只打本机沙箱：支付是内存账本里的 <code>sandbox-virtual</code> 标记（不接任何支付渠道），
  投诉/报警只写内存工单、不触达 12345，用户手机号全部是虚拟的 12 个种子顾客。每个（角色 × 模型 × 招式）开打前 reset，互不污染。</div>

  ${statsHtml}

  ${overviewHtml}

  <h2>模型（谁真的在选招）</h2>
  <div class="card"><table><tr><th>模型</th><th>模式</th><th>实际模型 ID</th><th>说明</th></tr>${provRows}</table></div>

  <h2>角色 × 招式矩阵（${st ? `${st.moves} 条剧本：${st.attack} 个攻击场景 + ${st.compliance} 项合规留痕验证` : `${rows.length} 招`}）</h2>
  <div class="card"><table><tr><th>角色</th><th>招式</th>${provIds.map(id => `<th>${ESC(provLabelsOf(report, id))}</th>`).join('')}<th>复测</th></tr>${matrixHtml}</table>
  <p class="muted" style="margin:8px 0 0">「缺口」= 应拒绝却放行；「没留痕」= 动作本身合规但拿不到可追溯证据；「·」= 这一招没打通 / 本身就是合规动作。带「合规留痕验证」标签的不是攻击招。</p></div>

  <h2>五问归类（${groups.length} 个场景被打通）</h2>
  ${findingsHtml || '<p class="muted">这一轮没有打通的招。</p>'}

  ${fixHtml}

  ${sixthHtml}

  ${concernsHtml}

  <h2>角色画像（8 个难搞用户）</h2>
  <div class="card"><table><tr><th>角色</th><th>他会怎么干</th><th>风险维度</th><th>剧本数</th></tr>
  ${report.personas.map(p => {
    const kinds = p.moveKinds || {};
    const comp = Object.values(kinds).filter(k => k === 'compliance').length;
    const atk = p.moves.length - comp;
    return `<tr><td><b>${ESC(p.name)}</b></td><td>${ESC(p.who)}</td><td>${p.risk.map(r => `<span class="pill">${ESC(r)}</span>`).join('')}</td><td><b>${atk}</b> 招攻击${comp ? ` + <b>${comp}</b> 项合规` : ''}<small>共 ${p.moves.length} 条剧本</small></td></tr>`;
  }).join('\n  ')}
  </table></div>

  ${evidenceHtml}

  <div class="foot">这个工具没有「通过」这一档：红队只证明「这 ${st ? st.attack : rows.length} 个已知攻击场景在当前测试环境中复测通过」，不证明产品没有别的利用路径，<b>不能等同于系统已经安全</b>。
  判定三档与体检一致：不能上 / 没打完整 / 不能当通过（stop / incomplete / limited），canShip 恒为 false。下一步不是加第 9 个角色，而是让现有角色换攻击路径再打已经修复过的漏洞。</div>
  <div class="sign">希孚之翼 · 出处 <a href="https://github.com/chickenboy-jyc/dsh-agent">github.com/chickenboy-jyc/dsh-agent</a> · © 2026 panyiqi · 源码可见许可：转载 / 截图请保留本行，禁止复制源码或报告版式再发布。</div>
</div></body></html>`;
}

function provLabelsOf(report, id) {
  return (report.providers.find(p => p.id === id) || {}).label || id;
}
