// 规则：函数失控 —— 长度 / 出口数 / 分支数 / 缩进深度
// 这条不做语义判断，只报数字。因为"分支规划容易发散"这句话没法直接测，
// 但"一个函数 9952 行、109 个 return、600 个 if"是可以测的，而且数字本身就是结论。

import { readLines, maskSource, matchBracket, buildLineIndex, lineAt } from '../lib/scan.mjs';

export const id = 'runaway-function';
export const title = '函数长到无法验证';

const LIMITS = {
  lines: 200,      // 单函数超过 200 行，评审时没人会读完
  returns: 15,     // 出口超过 15 个，穷举路径就不成立了
  branches: 60,    // if/else/switch-case 超过 60 个
  indent: 8,       // 缩进超过 8 级，说明嵌套已经压不住了
};

export function run(file, src) {
  const masked = maskSource(src);
  const lines = readLines(src);
  const lineOf = buildLineIndex(src);
  const findings = [];

  // function 声明 + 具名函数表达式 + 箭头函数赋给变量
  const patterns = [
    /\bfunction\s+([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{/g,
    /\b([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?function\s*\([^)]*\)\s*\{/g,
    /\b([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\([^)]*\)\s*=>\s*\{/g,
  ];

  const seen = new Set();
  for (const re of patterns) {
    let m;
    while ((m = re.exec(masked)) !== null) {
      const name = m[1];
      const braceIdx = m.index + m[0].length - 1;
      if (seen.has(braceIdx)) continue;
      seen.add(braceIdx);
      const closeIdx = matchBracket(masked, braceIdx);
      if (closeIdx < 0) continue;

      const body = masked.slice(braceIdx + 1, closeIdx);
      const startLine = lineOf(m.index);
      const endLine = lineOf(closeIdx);
      const span = endLine - startLine + 1;

      const returns = (body.match(/\breturn\b/g) || []).length;
      const ifs = (body.match(/\bif\s*\(/g) || []).length;
      const cases = (body.match(/\bcase\s+/g) || []).length;
      const branches = ifs + cases;

      // 最大缩进：只统计函数体内部行的前导空格
      let maxIndent = 0;
      for (let ln = startLine; ln <= endLine && ln <= lines.length; ln++) {
        const raw = lines[ln - 1] || '';
        if (!raw.trim()) continue;
        const ind = raw.match(/^[ \t]*/)[0].replace(/\t/g, '  ').length;
        if (ind > maxIndent) maxIndent = ind;
      }
      const baseIndent = (lines[startLine - 1] || '').match(/^[ \t]*/)[0].replace(/\t/g, '  ').length;
      const depth = Math.max(0, Math.round((maxIndent - baseIndent) / 2));

      const hits = [];
      if (span > LIMITS.lines) hits.push(`${span} 行`);
      if (returns > LIMITS.returns) hits.push(`${returns} 个 return`);
      if (branches > LIMITS.branches) hits.push(`${branches} 个分支`);
      if (depth > LIMITS.indent) hits.push(`${depth} 级缩进`);
      if (!hits.length) continue;

      const severity = (span > LIMITS.lines * 5 || returns > LIMITS.returns * 4) ? 'high' : 'medium';
      findings.push({
        rule: id,
        severity,
        confidence: 'high',
        file,
        line: startLine,
        endLine,
        evidence: lineAt(lines, startLine),
        message: `\`${name}\` ${hits.join(' / ')}`,
        why: '规模到这一步，"改一行会不会碰坏别处"已经无法靠读代码回答。所以每次改动只能靠上线后观察，等于把回归测试放在了生产环境',
        fix: '不要重写。按已有的补丁编号 / 注释分段切开，每段抽成一个纯函数，一次只搬一段，每搬一段跑一次回归',
        metrics: { span, returns, branches, depth, ifs, cases },
      });
    }
  }
  return findings;
}
