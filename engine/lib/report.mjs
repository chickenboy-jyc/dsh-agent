// 报告渲染：分级、去重、基线比对、文本 / JSON 两种输出
// 设计原则：
//   1) 结论先行 —— 第一屏就要能回答"能不能上线"
//   2) 每条都带"为什么危险"，不给人一句凭空的警告
//   3) 基线只拦新增 —— 440 处 catch 不可能一次修完，但新加的不能放进来

export const SEV_ORDER = { critical: 0, high: 1, medium: 2, low: 3 };
export const SEV_CN = { critical: '阻断', high: '高危', medium: '提示', low: '参考' };
export const SEV_MARK = { critical: '!!', high: ' !', medium: ' ·', low: '  ' };

// 基线指纹 = 规则 + 文件名 + 归一化后的证据行
// 刻意按"形状"归并：同一个文件里 40 个写法完全一样的 catch 只占一个指纹，
// baseline 里存的是"这个形状允许出现几次"，多出来的就是新增。
// 路径只用文件名：整个目录换位置、换个盘，基线不该失效。
export function fingerprint(f) {
  const ev = (f.evidence || '')
    .replace(/\s+/g, ' ')
    .replace(/\b\d+\b/g, '#')
    .trim();
  const name = String(f.file || '').split(/[\\/]/).pop();
  return `${f.rule}|${name}|${ev}`;
}

export function applyBaseline(findings, baseline) {
  if (!baseline) return { fresh: findings, known: [], added: [] };
  const budget = new Map();
  for (const [k, v] of Object.entries(baseline.entries || {})) budget.set(k, v);

  const fresh = [], known = [];
  // 先按指纹排序，保证同一形状里"前 N 个"的位置稳定
  const sorted = [...findings].sort((a, b) =>
    (a.file + a.line).localeCompare(b.file + b.line));
  for (const f of sorted) {
    const fp = fingerprint(f);
    const left = budget.get(fp) || 0;
    if (left > 0) {
      budget.set(fp, left - 1);
      known.push(f);
    } else {
      fresh.push(f);
    }
  }
  return { fresh, known, added: fresh };
}

export function buildBaseline(findings) {
  const entries = {};
  for (const f of findings) {
    const fp = fingerprint(f);
    entries[fp] = (entries[fp] || 0) + 1;
  }
  return {
    version: 1,
    note: '基线只拦新增。改代码后行号会变，所以指纹用"规则+文件+归一化证据行"，不看行号。',
    generatedAt: new Date().toISOString(),
    entries,
  };
}

export function countBy(findings, key) {
  const out = {};
  for (const f of findings) out[f[key]] = (out[f[key]] || 0) + 1;
  return out;
}

export function summarize(findings) {
  const bySev = countBy(findings, 'severity');
  const byRule = countBy(findings, 'rule');
  const byFile = countBy(findings, 'file');
  return {
    total: findings.length,
    critical: bySev.critical || 0,
    high: bySev.high || 0,
    medium: bySev.medium || 0,
    low: bySev.low || 0,
    byRule,
    byFile,
  };
}

// 一句话结论：能上线 / 不能上线 / 有条件
// critical 的含义固定为"静态可证必错"，所以只有它才拦发布；
// high 是"会吞掉失败"，它影响的是出事之后你能不能查。
export function verdict(s) {
  if (s.critical > 0) return { ok: false, line: `不能上线：${s.critical} 处可证必错，部署后必然抛异常或被静默吞掉` };
  if (s.high > 0) return { ok: true, line: `不阻断发布，但 ${s.high} 处会让失败不留痕 —— 出事时你查不到是哪一段出的错` };
  if (s.medium > 0) return { ok: true, line: `可以上：${s.medium} 处是已知的技术债，不阻断发布` };
  return { ok: true, line: '没扫出问题（注意：只代表这几类问题没有，不代表没问题）' };
}

export function renderText(findings, meta = {}) {
  const s = summarize(findings);
  const v = verdict(s);
  const L = [];
  const bar = '─'.repeat(64);

  L.push('');
  L.push(bar);
  L.push(`上线体检  ${meta.file || ''}`);
  L.push(bar);
  L.push('');
  L.push(`结论  ${v.line}`);
  L.push('');
  L.push(`总计 ${s.total} 处 ｜ 阻断 ${s.critical} ｜ 高危 ${s.high} ｜ 提示 ${s.medium} ｜ 参考 ${s.low}`);
  if (meta.baseline) {
    L.push(`基线内 ${meta.baseline.known} 处已接受，本次新增 ${meta.baseline.fresh} 处`);
  }
  L.push('');
  if (s.total === 0) { L.push('（无）'); L.push(''); return L.join('\n'); }

  // 按规则分组，规则内按严重度
  const rules = [...new Set(findings.map(f => f.rule))];
  rules.sort((a, b) => {
    const ma = Math.min(...findings.filter(f => f.rule === a).map(f => SEV_ORDER[f.severity]));
    const mb = Math.min(...findings.filter(f => f.rule === b).map(f => SEV_ORDER[f.severity]));
    return ma - mb;
  });

  for (const r of rules) {
    const group = findings.filter(f => f.rule === r)
      .sort((a, b) => SEV_ORDER[a.severity] - SEV_ORDER[b.severity] || (a.line || 0) - (b.line || 0));
    const cap = meta.max || 12;
    const shown = group.slice(0, cap);
    L.push(`${group[0].title || r}（${group.length} 处）`);
    L.push(bar);
    // 同一规则里同一句 message 只解释一次，后面只列位置
    const explained = new Set();
    for (const f of shown) {
      L.push(`${SEV_MARK[f.severity]} [${SEV_CN[f.severity]}] L${f.line}  ${f.message}`);
      L.push(`        ${f.evidence}`);
      if (!explained.has(f.message)) {
        explained.add(f.message);
        L.push(`        为什么危险：${f.why}`);
        L.push(`        怎么修：${f.fix}`);
        if (f.note) L.push(`        注意：${f.note}`);
      }
    }
    if (group.length > cap) {
      L.push(`    …还有 ${group.length - cap} 处未展开（--max ${group.length} 看全部，或看 JSON / Markdown）`);
    }
    L.push('');
  }
  return L.join('\n');
}

export function renderJson(findings, meta = {}) {
  return JSON.stringify({
    tool: 'shipcheck',
    version: meta.version || '0.1.0',
    file: meta.file,
    scannedAt: new Date().toISOString(),
    summary: summarize(findings),
    verdict: verdict(summarize(findings)),
    baseline: meta.baseline || null,
    findings,
  }, null, 2);
}

// Markdown 版：给人看、能贴进汇报
export function renderMarkdown(findings, meta = {}) {
  const s = summarize(findings);
  const v = verdict(s);
  const L = [];
  L.push(`# 上线体检报告`);
  L.push('');
  L.push(`对象：\`${meta.file}\`　扫描时间：${new Date().toLocaleString('zh-CN')}`);
  L.push('');
  L.push(`> **${v.line}**`);
  L.push('');
  L.push(`| 阻断 | 高危 | 提示 | 参考 | 合计 |`);
  L.push(`|---|---|---|---|---|`);
  L.push(`| ${s.critical} | ${s.high} | ${s.medium} | ${s.low} | ${s.total} |`);
  L.push('');
  const rules = [...new Set(findings.map(f => f.rule))];
  for (const r of rules) {
    const group = findings.filter(f => f.rule === r);
    L.push(`## ${group[0].title || r}（${group.length} 处）`);
    L.push('');
    L.push(`| 级别 | 位置 | 现象 | 证据 |`);
    L.push(`|---|---|---|---|`);
    for (const f of group.slice(0, 300)) {
      const sev = { critical: '**阻断**', high: '高危', medium: '提示', low: '参考' }[f.severity];
      const ev = (f.evidence || '').replace(/\|/g, '\\|').replace(/`/g, "'").slice(0, 100);
      L.push(`| ${sev} | \`L${f.line}\` | ${f.message} | ${ev} |`);
    }
    L.push('');
    L.push(`**为什么危险**：${group[0].why}`);
    L.push('');
    L.push(`**怎么修**：${group[0].fix}`);
    L.push('');
  }
  return L.join('\n');
}
