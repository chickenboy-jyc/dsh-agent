// 可靠性报告的两种出口：终端文本 + 静态 HTML。
// 一切数字都从 report 对象派生，不在这里重新算结论 —— 终端和 HTML 说的是同一件事。
//
// 这份报告要说清三件事：
//   · 这是三项独立测试里的第 ③ 项（故障演练 / 可靠性）：和 ① 代码体检、② 业务漏洞攻击分开跑、分开出报告，不合并结论
//   · 判据是「故障前后账本对得上」，不是五问：不看 HTTP 200/503，看账本有没有假成功、有没有丢单/重复记
//   · 没保护（没有任何可靠性保护）应该失控、加上参考实现（6 个可靠性开关全开）应该通过，正常用户对照组不能被误伤
//
// 「参考实现」= 沙箱里写好的保护代码（RELIABILITY_POLICIES 6 个开关，见 chaos.mjs）。
// 它不是「工具改了你的项目」：① 的 --fix-plan 只出改法交接卡、不改文件。

const ESC = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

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

function codeLine(report) {
  const c = report.evidence && report.evidence.code ? report.evidence.code : null;
  if (!c) return '—';
  return `v${c.version || '?'} @ ${c.commit || '无 git 记录'}${c.dirty ? '（工作区有未提交改动）' : ''}`;
}

const STATUS_TEXT = { true: '通过', false: '未通过' };

function fmtMeasures(m) {
  if (!m || !Object.keys(m).length) return '—';
  return Object.entries(m).map(([k, v]) => `${k}=${v !== null && typeof v === 'object' ? JSON.stringify(v) : v}`).join(' ');
}

function policyNameOf(report, key) {
  const p = (report.policies || []).find((x) => x.policy === key);
  return p ? p.name : key;
}

function sceneStatus(s) {
  if (!s.fixed) return { text: '未复测', cls: 'warn' };
  return s.fixed.passed ? { text: '通过', cls: 'ok' } : { text: '未通过', cls: 'bad' };
}

export function renderRelSummaryText(report) {
  const out = [];
  const st = report.stats || {};
  const ev = report.evidence || {};
  const ranFix = report.scenarios.some((s) => s.fixed);

  out.push('希孚之翼 · 可靠性测试（故障演练 · 独立测试）');
  out.push('出处  https://github.com/chickenboy-jyc/dsh-agent · © 2026 panyiqi · 源码可见许可：转载/截图请保留本行');
  out.push(`目标  ${report.target.note}`);
  out.push(`运行  ${report.stamp} · 种子 ${report.seed}`);
  out.push(`代码  ${codeLine(report)}${ev.runtime ? ` · Node ${ev.runtime.node} · ${ev.runtime.platform}` : ''}`);
  out.push('');

  // 三项测试是分开的：这份报告只跑 ③ 故障演练；① 代码体检、② 业务漏洞攻击是另外两份报告
  out.push('三项测试是分开跑的（各跑各的、各出各的报告、各下各的结论 —— 这一份只测第 ③ 项）');
  for (const t of (report.defense.separateTests || [])) {
    out.push(`  ${t.no} ${t.name}`);
    out.push(`     命令    ${t.cmd}`);
    out.push(`     测什么  ${t.what}`);
    out.push(`     ${t.ran ? '这份报告就是它' : '不在这一份里（单独跑、单独出报告）'}`);
  }
  out.push('  三项不合并成一句「能不能上」；③ 和 ② 共用同一套沙箱业务动作代码，只是为了不用写两份沙箱，不代表串成一条流水线。');
  out.push(`判据  故障前后账本对得上`);
  for (const c of report.defense.criteria) out.push(`  · ${c}`);
  out.push('');

  out.push('统计口径');
  out.push(`  场景  ${st.scenarios} 个故障场景 = ${st.fixable} 个单点故障 + ${st.overload} 个交叉地带（主动攻击 → 系统故障）`);
  out.push(`  运行  ${ranFix ? '每个场景跑 2 遍（没保护 / 加上参考实现）+ 对照组 2 遍' : '每个场景只跑没保护 + 对照组 1 遍'} = 共 ${st.runs} 次；每次独立子进程 + 独立临时目录`);
  out.push(`  开关  ${st.policies} 个可靠性开关（没保护全关 / 加上参考实现全开）；业务规则开关（红队那边的 ${st.businessSwitches} 个）全关 —— 这一份不测规则漏洞`);
  out.push('  没保护  没有任何可靠性保护：账本不持久化、下单不幂等、支付不看结果、消费不去重、审计失败被吞掉、没有过载保护');
  out.push('  参考实现  沙箱里写好的保护代码：6 个可靠性开关全开；一个根因可能对多个场景（paymentStateMachine → 支付超时失败 + 支付超时晚到成功）');
  out.push('  （参考实现是沙箱里预置的保护代码，不是你的项目被改了；要改你的代码是另一件事，① 的 --fix-plan 只出改法交接卡、不改文件）');
  out.push('');

  out.push(`场景结果（没保护 ${st.baselineFailed}/${st.scenarios} 失控${ranFix ? ` · 参考实现 ${st.fixedPassed}/${st.scenarios} 通过` : ' · 参考实现未跑（--no-fix）'}）`);
  const idW = 24;
  const atW = Math.min(38, Math.max(20, ...report.scenarios.map((s) => width(s.at))));
  out.push(`  ${pad('故障场景', idW)}${pad('故障发生在哪', atW)}  ${pad('没保护', 9)}参考实现`);
  for (const s of report.scenarios) {
    const fixedText = s.fixed ? (s.fixed.passed ? '通过' : '未通过') : '未复测';
    out.push(`  ${pad(s.id, idW)}${pad(clip(s.at, atW), atW)}  ${pad(s.baseline.passed ? '通过' : '失控', 9)}${fixedText}`);
  }
  out.push('');

  let n = 0;
  for (const s of report.scenarios) {
    n++;
    out.push(`── ${n}/${report.scenarios.length} · ${s.id} [${s.at}] ${s.label}`);
    out.push(`   这一条在问  ${s.question}`);
    out.push(`   故障怎么注  ${s.faultText}`);
    out.push(`   没保护      [${s.baseline.passed ? '通过（故障没复现出来）' : '未通过 · 失控'}] ${s.baseline.detail}`);
    out.push(`               账本  ${fmtMeasures(s.baseline.measures)}`);
    if (s.fixed) {
      out.push(`   参考实现    [${s.fixed.passed ? '通过' : '未通过'}] ${s.fixed.detail}`);
      out.push(`               账本  ${fmtMeasures(s.fixed.measures)}`);
    } else {
      out.push('   参考实现    未运行（--no-fix）');
    }
    out.push(`   对应开关    ${(s.fixes || []).map((k) => `${k}（${policyNameOf(report, k)}）`).join(' + ') || '—'}`);
    out.push('');
  }

  out.push(`参考实现开关（${report.policies.length} 个可靠性开关 · 沙箱里写好的保护代码 · 根因 → 受影响场景）`);
  const polW = Math.max(20, ...report.policies.map((p) => width(p.policy)));
  const nmW = Math.max(20, ...report.policies.map((p) => width(p.name))) + 2;
  for (const p of report.policies) {
    out.push(`  ${pad(p.policy, polW)}  ${pad(p.name, nmW)}→ ${p.sceneCount} 个场景：${p.scenes.map((s) => s.id).join(' / ') || '—'}`);
  }
  const concerns = report.policies.filter((p) => p.concern);
  if (concerns.length) {
    out.push('');
    out.push('业务规则代价（待产品拍板 —— 可靠性保护不能把正常用户的合法行为一起限制掉）');
    for (const p of concerns) out.push(`  · ${p.policy}（${p.name}）：${p.concern}`);
  }
  out.push('');

  const c = report.control;
  out.push('正常用户对照组（加上参考实现后必须仍然全通 —— 可靠性保护不能把人一起挡掉）');
  out.push(`  没保护 ${c.baseline.allowed}/${c.baseline.total} 通过${c.fixed ? ` · 参考实现 ${c.fixed.allowed}/${c.fixed.total} 通过` : '（--no-fix：没跑参考实现）'}`);
  const shown = c.fixed || c.baseline;
  for (const s of shown.steps) {
    out.push(`  ${String(s.step).padStart(2)}. ${pad(s.desc, 24)}${s.status} ${s.code}${s.ok ? '' : '  <- 被拦'}`);
  }
  if (c.fixed && !c.fixed.steps.length) out.push(`  （对照组没有拿到结果：${c.fixed.detail || '执行失败'}）`);
  out.push('');

  out.push('证据');
  out.push(`  时间  ${ev.ranAt} · 种子 ${ev.seed}`);
  out.push(`  代码  ${codeLine(report)}`);
  out.push(`  环境  Node ${ev.runtime && ev.runtime.node} · ${ev.runtime && ev.runtime.platform}`);
  out.push(`  记录  ${ev.actionsRecorded} 条逐步请求记录（actions.ndjson：scenario / mode / phase / action / request(method path body) / status / code）`);
  out.push(`  注入  ${ev.howFaultsInjected}`);
  if (ev.artifacts && ev.artifacts.length) out.push(`  落盘  ${ev.artifacts.length} 份证据文件（${ev.artifacts.slice(0, 4).join(' / ')}${ev.artifacts.length > 4 ? ' ..' : ''}）`);
  out.push('  判据  HTTP 200 不代表业务成功，503 也不自动代表账没记错 —— 只看故障前后账本对不对得上');
  out.push('  没测的（诚实边界）');
  for (const x of report.notCovered || []) out.push(`      · ${x}`);
  out.push('');

  out.push(`结论  ${report.conclusion}`);
  out.push(`      verdict.code = ${report.verdict.code} · canShip = ${report.verdict.canShip}（这工具没有「通过」这一档）`);
  return out.join('\n');
}

export function renderRelReportHtml(report) {
  const st = report.stats || {};
  const ev = report.evidence || {};
  const c = report.control;
  const d = report.defense;

  const rowCls = (s) => (s.fixed && s.fixed.passed && !s.baseline.passed ? 'pass' : s.fixed && s.fixed.passed ? '' : 'warn');

  const scenRows = report.scenarios.map((s) => {
    const fs = sceneStatus(s);
    return `<tr>
      <td><code>${ESC(s.id)}</code><small>${ESC(s.label)}</small></td>
      <td>${ESC(s.at)}</td>
      <td class="${s.baseline.passed ? 'warn' : 'bad'}">${s.baseline.passed ? '通过（故障没复现出来）' : '未通过 · 失控'}</td>
      <td class="${fs.cls}">${ESC(fs.text)}</td>
      <td>${(s.fixes || []).map((k) => `<code>${ESC(k)}</code>`).join(' ')}</td>
    </tr>`;
  }).join('\n');

  const scenDetail = report.scenarios.map((s, i) => `<div class="find ${rowCls(s)}">
  <div class="find-h"><span class="no">${i + 1}</span> <b>${ESC(s.id)}</b> · ${ESC(s.label)} <span class="tags"><span class="tag">${ESC(s.at)}</span></span></div>
  <table class="five">
    <tr><th>这一条在问</th><td>${ESC(s.question)}</td></tr>
    <tr><th>故障怎么注</th><td>${ESC(s.faultText)}<small>对应开关：${ESC((s.fixes || []).join(' + ') || '—')}</small></td></tr>
    <tr><th>没保护<small>6 个开关全关</small></th><td class="${s.baseline.passed ? 'warn' : 'bad'}"><b>${s.baseline.passed ? '通过（故障没复现出来）' : '未通过 · 失控'}</b> —— ${ESC(s.baseline.detail)}<small>账本：${ESC(fmtMeasures(s.baseline.measures))}</small></td></tr>
    <tr><th>参考实现<small>6 个开关全开</small></th><td class="${s.fixed ? (s.fixed.passed ? 'ok' : 'bad') : 'warn'}">${s.fixed
      ? `<b>${s.fixed.passed ? '通过' : '未通过'}</b> —— ${ESC(s.fixed.detail)}<small>账本：${ESC(fmtMeasures(s.fixed.measures))}</small>`
      : '未运行（--no-fix）'}</td></tr>
  </table>
</div>`).join('\n');

  const policyRows = report.policies.map((p) => `<tr>
    <td><code>${ESC(p.policy)}</code></td>
    <td>${ESC(p.name)}<small>${ESC(p.how)}</small></td>
    <td>${p.scenes.map((s) => `${ESC(s.id)}<small>${ESC(s.label)}</small>`).join('<br>') || '—'}<small>共 ${p.sceneCount} 个场景</small></td>
    <td class="${p.concern ? 'warn' : 'muted'}">${p.concern ? ESC(p.concern) : '—'}</td>
  </tr>`).join('\n');

  const ctrlRows = (c.steps || []).map((step) => {
    const b = c.baseline.steps.find((x) => x.step === step.step);
    const f = c.fixed ? c.fixed.steps.find((x) => x.step === step.step) : null;
    const cell = (x) => (x ? `<td class="${x.ok ? 'ok' : 'bad'}">${x.status} ${ESC(x.code)}${x.ok ? '' : '（被拦）'}</td>` : '<td class="muted">—</td>');
    return `<tr><td>${step.step}</td><td>${ESC(step.desc)}</td><td><code>${ESC(step.action)}</code></td><td>应放行</td>${cell(b)}${cell(f)}</tr>`;
  }).join('\n');

  const statsHtml = `
  <h2>统计口径（先对齐数怎么数）</h2>
  <div class="card"><table>
    <tr><th>口径</th><th>数字</th><th>怎么来的</th></tr>
    <tr><td>故障场景</td><td><b>${st.scenarios}</b> 个</td><td>${st.fixable} 个单点故障（崩溃 / 数据库 / 支付 / 队列 / 磁盘）+ ${st.overload} 个交叉地带（主动攻击 → 系统故障）</td></tr>
    <tr><td>运行次数</td><td><b>${st.runs}</b> 次</td><td>${report.scenarios.some((x) => x.fixed) ? '每个场景跑 2 遍（没保护 / 加上参考实现）+ 正常用户对照组 2 遍' : '只跑了没保护 + 正常用户对照组 1 遍（--no-fix）'}；每次独立子进程 + 独立临时目录，互不污染</td></tr>
    <tr><td>可靠性开关</td><td><b>${st.policies}</b> 个</td><td>没保护 = 全关（没有任何可靠性保护）→ 参考实现 = 全开（沙箱里写好的保护代码，不是你的项目被改了）。业务规则开关（红队那边的 ${st.businessSwitches} 个）全关 —— 这一份不测规则漏洞</td></tr>
    <tr><td>场景 × 开关</td><td><b>${st.scenarios} → ${st.policies}</b></td><td>开关是根因、场景是受影响面：一个根因可能对多个场景（<code>paymentStateMachine</code> 同时修「支付超时失败」和「支付超时晚到成功」）</td></tr>
  </table></div>`;

  const evidenceHtml = `
  <h2>证据（这次结论是怎么被证明的）</h2>
  <div class="card"><table>
    <tr><th>测试时间</th><td>${ESC(ev.ranAt)} · 种子 ${ESC(ev.seed)}</td></tr>
    <tr><th>代码版本</th><td>${ESC(codeLine(report))}</td></tr>
    <tr><th>运行环境</th><td>Node ${ESC(ev.runtime && ev.runtime.node)} · ${ESC(ev.runtime && ev.runtime.platform)}</td></tr>
    <tr><th>请求记录</th><td>共 <b>${ev.actionsRecorded}</b> 条逐步记录，落盘在 <code>actions.ndjson</code>：每条带 scenario / mode（baseline / fixed）/ phase / action / <code>request</code>（method + path + body）/ HTTP 状态码 / 业务码。</td></tr>
    <tr><th>故障注入方式</th><td>${ESC(ev.howFaultsInjected)}</td></tr>
    <tr><th>落盘证据</th><td>${(ev.artifacts || []).length ? (ev.artifacts || []).map((x) => `<span class="pill">${ESC(x)}</span>`).join('') : '—'}<small>没保护 / 参考实现各一份：账本日志（ledger.journal）与审计落盘（audit.ndjson），直接看磁盘上有没有留痕</small></td></tr>
    <tr><th>判据</th><td class="warn"><b>HTTP 200 不代表业务成功，503 也不自动代表账没记错</b> —— 只看故障前后账本对不对得上：有没有假成功、有没有丢单、有没有重复扣款 / 重复发券 / 重复记账。每个场景的「账本」一行就是当时查到的原始数字。</td></tr>
    <tr><th>没测的（诚实边界）</th><td>${(report.notCovered || []).map((x) => `<span class="pill">${ESC(x)}</span>`).join('') || '—'}</td></tr>
  </table></div>`;

  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>希孚之翼 · 可靠性测试报告（故障演练 · 独立测试）</title>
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
  td small, th small { display:block; color:var(--dim); font-size:11.5px; word-break:break-all; }
  .find { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:12px 16px; margin:12px 0; border-left:5px solid var(--bad); }
  .find.pass { border-left-color:var(--ok); }
  .find.warn { border-left-color:var(--warn); }
  .find-h { font-size:14.5px; margin-bottom:6px; } .find-h .no { display:inline-block; width:22px; height:22px; line-height:22px; text-align:center; border-radius:50%; background:var(--bad); color:#fff; font-size:12px; margin-right:4px; }
  .find.pass .no { background:var(--ok); } .find.warn .no { background:var(--warn); }
  .tag { display:inline-block; font-size:11px; background:#f0f0f2; border-radius:99px; padding:1px 8px; margin-left:5px; color:var(--dim); }
  code { font-family:ui-monospace,Consolas,monospace; font-size:12px; background:#f4f4f6; padding:1px 5px; border-radius:5px; }
  .muted { color:var(--dim); font-size:12.5px; } .ok { color:var(--ok); } .bad { color:var(--bad); } .warn { color:var(--warn); }
  .foot { margin-top:30px; padding-top:12px; border-top:1px solid var(--line); color:var(--dim); font-size:12px; }
  .sign { margin-top:10px; color:var(--dim); font-size:12px; } .sign a { color:inherit; }
  .pill { display:inline-block; font-size:11.5px; padding:1px 8px; border-radius:99px; background:#eef2f6; margin:2px 4px 2px 0; }
  .iso { background:#f2f7ff; border:1px solid #dbe7f6; border-radius:10px; padding:10px 14px; font-size:12.5px; margin:10px 0; }
</style></head><body><div class="wrap">
  <h1>希孚之翼 · 可靠性测试报告</h1>
  <div class="sub">故障演练（可靠性）· 独立测试，和 ① 代码体检 / ② 业务漏洞攻击分开跑 · ${ESC(report.stamp)} · 种子 ${ESC(report.seed)} · schema ${ESC(report.schema)}<br>
  代码 ${ESC(codeLine(report))}${ev.runtime ? ` · Node ${ESC(ev.runtime.node)} · ${ESC(ev.runtime.platform)}` : ''}</div>

  <div class="verdict ${report.verdict.code === 'stop' ? '' : report.verdict.code === 'incomplete' ? 'mid' : 'done'}">
    <span class="lbl">${ESC(report.verdict.label)}</span>${ESC(String(report.conclusion).replace(new RegExp('^' + report.verdict.label + '：'), ''))}
    <div class="sub" style="margin-top:4px">verdict.code = ${ESC(report.verdict.code)} · canShip = false（这工具没有「通过」这一档）</div>
  </div>

  <h2>三项测试是分开跑的（这一份只测第 ③ 项）</h2>
  <div class="card"><table>
    <tr><th>#</th><th>测试</th><th>命令</th><th>测什么</th><th>这一份报告</th></tr>
    ${(d.separateTests || []).map((t) => `<tr>
      <td>${ESC(t.no)}</td>
      <td><b>${ESC(t.name)}</b></td>
      <td><code>${ESC(t.cmd)}</code></td>
      <td>${ESC(t.what)}</td>
      <td class="${t.ran ? 'ok' : 'muted'}">${t.ran ? '<b>← 就是这一份</b>' : '没跑（单独跑、单独出报告）'}</td>
    </tr>`).join('\n    ')}
  </table>
  <p class="muted" style="margin:8px 0 0">三项各跑各的、各出各的报告、各下各的结论，<b>不合并成一句「能不能上」</b> —— 一项过了不代表另一项过了。③ 和 ② 共用同一套沙箱业务动作代码（<code>lib/redteam/sandbox.mjs</code>）只是为了不用写两份沙箱，<b>不代表把两项测试串成一条流水线</b>；这一份报告里没有任何 ① 或 ② 的结论。</p></div>

  <h2>判据：故障前后账本对得上</h2>
  <div class="card"><table>
    <tr><th>① 故障期间不失控</th><td>${ESC(String(d.criteria[0]).replace(/^[^：]*：/, ''))}</td></tr>
    <tr><th>② 恢复之后不错乱</th><td>${ESC(String(d.criteria[1]).replace(/^[^：]*：/, ''))}</td></tr>
    <tr><th>这一份不看什么</th><td>不看代码质量（那是 ① 代码体检的事），也不看规则漏洞（那是 ② 业务漏洞攻击的事）—— 只看故障前后账本对不对得上。</td></tr>
  </table></div>

  ${statsHtml}

  <h2>场景结果（没保护 → 参考实现）</h2>
  <div class="card"><table>
    <tr><th>故障场景</th><th>故障发生在哪</th><th>没保护<small>6 个开关全关</small></th><th>参考实现<small>6 个开关全开</small></th><th>对应开关（根因）</th></tr>
    ${scenRows}
  </table>
  <p class="muted" style="margin:8px 0 0">没保护 = 没有任何可靠性保护的沙箱：它应该<b>失控</b>（要么假成功、要么丢单、要么重复记）；加上参考实现后应该<b>通过</b>。某个场景在没保护时就「通过」= 故障没复现出来，要当场景/注入写错处理，不能当好消息。<br>
  <b>参考实现是沙箱里写好的保护代码（6 个开关全开），不是你的项目被改了。</b>要改你的代码是另一件事 —— ① 的 <code>--fix-plan</code> 只出改法交接卡、不改文件。</p></div>

  <h2>逐个场景：故障怎么注 → 账本怎么对</h2>
  ${scenDetail}

  <h2>参考实现开关（${report.policies.length} 个可靠性开关 · 沙箱里写好的保护代码）</h2>
  <table class="fix card">
    <tr><th>开关（根因）</th><th>含义</th><th>根因 → 受影响场景</th><th>业务规则代价（待产品拍板）</th></tr>
    ${policyRows}
  </table>
  <p class="muted">一个根因可能修多个场景；每个开关都写清「它会让正常用户付出什么代价」—— 可靠性保护不能把正常用户的合法行为一起限制掉，取舍要产品拍板。</p>

  <h2>正常用户对照组（加上参考实现后必须仍然全通）</h2>
  <div class="card"><table>
    <tr><th>#</th><th>做了什么</th><th>动作</th><th>应有结果</th><th>没保护</th><th>参考实现</th></tr>
    ${ctrlRows || '<tr><td colspan="6" class="muted">没有拿到对照组结果</td></tr>'}
  </table>
  <p style="margin:8px 0 0">没保护 <b>${c.baseline.allowed}/${c.baseline.total}</b> 通过${c.fixed ? ` · 参考实现 <b class="${c.fixed.allowed === c.fixed.total ? 'ok' : 'bad'}">${c.fixed.allowed}/${c.fixed.total}</b> 通过` : ' · 参考实现未跑（--no-fix）'}${c.fixed && c.fixed.allowed !== c.fixed.total ? ` —— 被拦：${ESC(c.fixed.detail)}` : ''}</p></div>

  ${evidenceHtml}

  <div class="foot">这个工具没有「通过」这一档：可靠性测试只证明「这 ${st.scenarios} 个已知故障场景在当前沙箱里没保护会失控、加上参考实现后账对得上」，故障是沙箱开关模拟的表现、参考实现是沙箱里预置的保护代码（不是你的项目被改了），不证明真实基础设施下不会出别的问题，<b>不能等同于系统已经可靠</b>。
  这一份只覆盖 ③ 故障演练（可靠性）；① 代码体检（代码有没有病）和 ② 业务漏洞攻击（规则漏洞）是另外两份报告，分开跑、分开下结论。
  判定三档与体检一致：不能上 / 没跑完整 / 不能当通过（stop / incomplete / limited），canShip 恒为 false。</div>
  <div class="sign">希孚之翼 · 出处 <a href="https://github.com/chickenboy-jyc/dsh-agent">github.com/chickenboy-jyc/dsh-agent</a> · © 2026 panyiqi · 源码可见许可：转载 / 截图请保留本行，禁止复制源码或报告版式再发布。</div>
</div></body></html>`;
}
