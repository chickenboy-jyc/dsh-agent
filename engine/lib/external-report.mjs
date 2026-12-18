// 外部检查器结果的渲染。**这里是纯字符串拼装，不做任何判定。**
//
// 为什么单独一个文件，而不是塞在 engine/lib/report.mjs 里：
// report.mjs 是**确定性**输出层，所有数字都要能进退出码、进基线、进 CI。
// 外部检查器恰恰相反 —— 它随环境变（装没装、什么版本、什么规则集），
// 所以它连"住在同一个文件里"这件事都不该发生。物理隔离比注释可靠。
//
// 为什么不是 bin/shipcheck.mjs 里的私有函数：那样没法单独测。
// 而这里最该被锁的就是**文案**：「没查成」和「0 条」是相反的结论，
// 写反了没人看得出，但人拿到的处置方向会完全反过来。
// 靠"把 PATH 清空再跑一遍 CLI"去测它，测的是环境能不能藏住检查器，不是文案对不对。

export const EXT_LINE = '─'.repeat(72);

const rel = (p) => {
  const s = String(p || '');
  const cwd = process.cwd();
  return s.startsWith(cwd) ? s.slice(cwd.length + 1).replace(/\\/g, '/') : s;
};

export function renderExternalText(ext) {
  const out = [];
  out.push('');
  out.push(EXT_LINE);
  out.push('外部检查器（oxlint）  ★ 这一节不计入结论，不影响退出码');
  out.push(EXT_LINE);
  if (!ext || !ext.ok) {
    // 这两句必须分开写，而且必须都在。"没查"和"没事"是相反的结论。
    out.push(`没查成：${(ext && ext.reason) || '未知原因'}`);
    out.push('');
    out.push('这不是「没问题」，是这一类检查根本没做。');
    return out.join('\n');
  }
  const diags = ext.diagnostics || [];
  const errs = diags.filter(d => d.severity === 'high');
  const warns = diags.filter(d => d.severity !== 'high');
  out.push(`扫了 ${ext.scannedFiles} 个文件 / ${ext.rulesLoaded ?? '?'} 条规则`
    + ` → ${errs.length} 条 error，${warns.length} 条 warning`);
  const show = [...errs, ...warns].slice(0, 8);
  for (const d of show) {
    const tag = d.severity === 'high' ? 'error  ' : 'warning';
    out.push(`  ${tag} ${rel(d.file)}:${d.line}  ${d.rule}`);
    if (d.message) out.push(`          ${d.message}`);
  }
  if (diags.length > show.length) out.push(`  …… 另有 ${diags.length - show.length} 条未展开`);
  if (!diags.length) out.push('  （0 条 —— 这是检查器给出的结论，不是本工具的判定）');
  return out.join('\n');
}

// --quiet 下的那一行。同样只拼字符串。
export function renderExternalQuiet(ext) {
  if (!ext) return '';
  return ext.ok
    ? `外部检查器（不计入结论）：${(ext.diagnostics || []).length} 条`
    : `外部检查器没查成（不计入结论）：${ext.reason}`;
}
