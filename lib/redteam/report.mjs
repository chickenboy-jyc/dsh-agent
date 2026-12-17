// 红队报告的两种出口：终端文本 + 静态 HTML。
// 一切数字都从 report 对象派生，不在这里重新算结论 —— 终端和 HTML 说的是同一件事。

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

export function renderSummaryText(report) {
  const out = [];
  out.push('希孚之翼 · 红队对抗测试');
  out.push(`目标  ${report.target.kind === 'sandbox' ? '内置沙箱' : '指定目标'} ${report.target.url}`);
  out.push(`      ${report.target.note}`);
  out.push('');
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
  out.push('角色 × 招式矩阵（打穿=应拒绝却放行  无痕=没留可追溯证据  ·=没打穿/合规）');
  const rows = matrixRows(report);
  const nameW = Math.min(34, Math.max(12, ...rows.map(r => width(`${r.personaName}·${r.title}`))));
  out.push(`  ${pad('角色 · 招式', nameW)}  ${provIds.map(id => pad(provLabels[id], 8)).join('')}复测`);
  for (const r of rows) {
    const cells = provIds.map(id => {
      const v = r.providers[id];
      return pad(v === 'clean' ? '·' : v === 'gap' ? '打穿' : v === 'unlogged' ? '无痕' : '误伤', 8);
    }).join('');
    const closed = r.closed === null ? '—' : r.closed ? '收口' : '仍开';
    out.push(`  ${pad(clip(`${r.personaName}·${r.title}`, nameW), nameW)}  ${cells}${closed}`);
  }
  out.push('');

  const groups = distinctGapGroups(report);
  out.push(`打通的缺口 ${groups.length} 招（共 ${rows.length} 招）：`);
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
    const v = g.verification;
    if (v === undefined || g.providers.length === 0) { /* noop */ }
  }
  if (report.verify.ran) {
    const closedGroups = groups.filter(g => {
      const mine = report.findings.filter(f => f.persona === g.persona && f.moveId === g.moveId);
      return mine.every(f => f.verification && f.verification.closed);
    }).length;
    out.push('');
    out.push('修复 → 复测');
    out.push(`  补丁  ${report.fixPlan.length} 个策略开关：${report.fixPlan.map(p => p.policy).join(' / ') || '（无）'}`);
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
  out.push('');
  out.push(`结论  ${report.conclusion}`);
  out.push(`      canShip = ${report.verdict.canShip}（这工具没有「通过」这一档）`);
  return out.join('\n');
}

export function renderReportHtml(report) {
  const groups = distinctGapGroups(report);
  const provIds = report.providers.map(p => p.id);
  const rows = matrixRows(report);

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
    return `<tr><td>${ESC(r.personaName)}</td><td>${ESC(r.title)}<small>${ESC(r.where)}</small></td>${cells}<td>${closed}</td></tr>`;
  }).join('\n');

  const findingsHtml = groups.map((g, i) => {
    const v = g.verification;
    return `<div class="find ${g.verdict === 'gap' ? 'gap' : 'warn'}">
  <div class="find-h"><span class="no">${i + 1}</span> <b>${ESC(g.personaName)}</b> · ${ESC(g.title)}
    <span class="tags">${g.providers.map(p => `<span class="tag">${ESC(p)}</span>`).join('')}</span></div>
  <table class="five">
    <tr><th>① 漏洞发生在哪</th><td>${ESC(g.five.where)}</td></tr>
    <tr><th>② 可能造成什么业务损失</th><td>${ESC(g.five.loss)}</td></tr>
    <tr><th>③ 系统是否发现异常</th><td class="${g.five.detectedYes ? 'ok' : 'bad'}">${ESC(g.five.detected)}</td></tr>
    <tr><th>④ 是否正确限制了操作</th><td class="${g.five.limitedYes === true ? 'ok' : g.five.limitedYes === false ? 'bad' : ''}">${ESC(g.five.limited)}</td></tr>
    <tr><th>⑤ 是否留下可追溯记录</th><td class="${g.five.loggedYes ? 'ok' : 'bad'}">${ESC(g.five.logged)}</td></tr>
    <tr><th>业务影响</th><td>${ESC(g.impact)}</td></tr>
    <tr><th>修法</th><td><code>${ESC((g.fix?.policies || []).join(' + ') || '—')}</code> ${ESC(g.fix?.hint || '')}</td></tr>
    ${v ? `<tr><th>复测</th><td class="${v.closed ? 'ok' : 'bad'}">${v.closed ? '已收口：同一套剧本再打一遍被挡住了' : `仍开：${v.issues.map(x => `第 ${x.step} 步 ${ESC(x.kind)}`).join('、')}`}</td></tr>` : ''}
  </table>
  <details><summary>复现步骤（${g.repro.length} 步）</summary>
    <table class="repro"><tr><th>#</th><th>做了什么</th><th>请求</th><th>应有结果</th><th>实际</th><th>留痕</th></tr>
    ${g.repro.map(s => `<tr><td>${s.step}</td><td>${ESC(s.desc)}</td><td><code>${ESC(s.request)}${s.times ? ` ×${s.times}` : ''}</code>${s.body ? `<small>${ESC(JSON.stringify(s.body))}</small>` : ''}</td><td>${s.expect === 'block' ? '应拒绝' : '应放行'}</td><td>${s.status} ${ESC(s.code)}</td><td>${s.logged ? '有' : '无'}</td></tr>`).join('\n    ')}
    </table>
  </details>
</div>`;
  }).join('\n');

  const fixHtml = report.verify.ran ? `
  <h2>修复 → 再攻击复测</h2>
  <p class="muted">修复 = 模拟开发 Agent 提交的补丁：把缺口对应的沙箱保护开关打开（下面是补丁清单，修法文字就是给真人开发看的交接卡）。</p>
  <table class="fix">
    <tr><th>开关</th><th>含义</th><th>修法</th><th>修了哪些缺口</th></tr>
    ${report.fixPlan.map(p => `<tr><td><code>${ESC(p.policy)}</code></td><td>${ESC(p.name)}</td><td>${ESC(p.how)}</td><td>${p.fixes.length} 条 finding</td></tr>`).join('\n    ')}
  </table>
  <p>复测：缺口 <b>${groups.length}</b> 招 → 收口 <b>${groups.filter(g => report.findings.filter(f => f.persona === g.persona && f.moveId === g.moveId).every(f => f.verification && f.verification.closed)).length}</b> 招，
     仍开 <b>${report.verify.open}</b> 条；正常用户对照组 ${report.verify.control ? `${report.verify.control.after.allowed}/${report.verify.control.after.total} 步通过（修复前 ${report.verify.control.before.allowed}/${report.verify.control.before.total}）` : '—'}，
     误伤 <b>${report.verify.overblocks.length}</b> 处。</p>
  ${report.verify.overblocks.length ? `<p class="bad">误伤明细：${report.verify.overblocks.map(o => `${ESC(o.persona)} 第 ${o.step} 步 ${ESC(o.desc)}（${ESC(o.code)}）`).join('；')}</p>` : ''}
  ` : '<h2>修复 → 再攻击复测</h2><p class="warn">未运行（--no-fix）—— 缺口还没修也没复测。</p>';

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
  .pill { display:inline-block; font-size:11.5px; padding:1px 8px; border-radius:99px; background:#eef2f6; margin-right:4px; }
  .iso { background:#f2f7ff; border:1px solid #dbe7f6; border-radius:10px; padding:10px 14px; font-size:12.5px; margin:10px 0; }
</style></head><body><div class="wrap">
  <h1>希孚之翼 · 红队对抗测试报告</h1>
  <div class="sub">${ESC(report.stamp)} · 种子 ${ESC(report.seed)} · 目标 ${ESC(report.target.url)} · schema ${ESC(report.schema)}</div>

  <div class="verdict ${report.verdict.code === 'stop' ? '' : report.verdict.code === 'incomplete' ? 'mid' : 'done'}">
    <span class="lbl">${ESC(report.verdict.label)}</span>${ESC(String(report.conclusion).replace(new RegExp('^' + report.verdict.label + '：'), ''))}
    <div class="sub" style="margin-top:4px">verdict.code = ${ESC(report.verdict.code)} · canShip = false（这工具没有「通过」这一档）</div>
  </div>

  <div class="iso">${ESC(report.target.note)} —— 红队只打本机沙箱：支付是内存账本里的 <code>sandbox-virtual</code> 标记（不接任何支付渠道），
  投诉/报警只写内存工单、不触达 12345，用户手机号全部是虚拟的 12 个种子顾客。每个（角色 × 模型 × 招式）开打前 reset，互不污染。</div>

  <h2>模型（谁真的在选招）</h2>
  <div class="card"><table><tr><th>模型</th><th>模式</th><th>实际模型 ID</th><th>说明</th></tr>${provRows}</table></div>

  <h2>角色 × 招式矩阵（${rows.length} 招）</h2>
  <div class="card"><table><tr><th>角色</th><th>招式</th>${provIds.map(id => `<th>${ESC(provLabelsOf(report, id))}</th>`).join('')}<th>复测</th></tr>${matrixHtml}</table>
  <p class="muted" style="margin:8px 0 0">「缺口」= 应拒绝却放行；「没留痕」= 动作本身合规但拿不到可追溯证据；「·」= 这一招没打通 / 本身就是合规动作。</p></div>

  <h2>五问归类（${groups.length} 招被打通）</h2>
  ${findingsHtml || '<p class="muted">这一轮没有打通的招。</p>'}

  ${fixHtml}

  <h2>角色画像（8 个难搞用户）</h2>
  <div class="card"><table><tr><th>角色</th><th>他会怎么干</th><th>风险维度</th><th>招式</th></tr>
  ${report.personas.map(p => `<tr><td><b>${ESC(p.name)}</b></td><td>${ESC(p.who)}</td><td>${p.risk.map(r => `<span class="pill">${ESC(r)}</span>`).join('')}</td><td>${p.moves.length} 招</td></tr>`).join('\n  ')}
  </table></div>

  <div class="foot">这个工具没有「通过」这一档：红队只证明「这 ${rows.length} 招在这套沙箱上没打通」，不证明产品没有别的利用路径。
  判定四档与体检一致：不能上 / 没打完整 / 不能当通过（stop / incomplete / limited），canShip 恒为 false。</div>
</div></body></html>`;
}

function provLabelsOf(report, id) {
  return (report.providers.find(p => p.id === id) || {}).label || id;
}
