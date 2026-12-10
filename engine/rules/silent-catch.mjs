// 规则：静默 catch —— 捕获了异常但完全不用
// 区分三档，因为危险程度差很多：
//   critical: catch 块里有 return / throw 之外的控制流 → 断链（后面的分支不执行）
//   high:     catch 块里只有注释 → 失败不留痕
//   medium:   catch 块有代码但从未引用异常变量 → 兜底生效了但没人知道

import { readLines, maskSource, matchBracket, buildLineIndex, lineAt } from '../lib/scan.mjs';

export const id = 'silent-catch';
export const title = '异常被吞掉，失败不留痕';

export function run(file, src) {
  const masked = maskSource(src);
  const lines = readLines(src);
  const lineOf = buildLineIndex(src);
  const findings = [];

  const catchRe = /\bcatch\s*\(\s*([A-Za-z_$][\w$]*)?\s*\)\s*\{/g;
  let m;
  while ((m = catchRe.exec(masked)) !== null) {
    const varName = m[1];
    const braceIdx = m.index + m[0].length - 1;
    const closeIdx = matchBracket(masked, braceIdx);
    if (closeIdx < 0) continue;

    const bodyMasked = masked.slice(braceIdx + 1, closeIdx);
    const bodyRaw = src.slice(braceIdx + 1, closeIdx);
    const ln = lineOf(m.index);

    // 用到异常变量了吗
    // 这里必须允许 `e.message`、`e.stack` 这种"当对象用"的写法。
    // 原来的写法要求 e 后面跟非点号字符，等于把最常见的 `console.error(e.message)`
    // 判成"没引用异常" —— 一整类降级有痕的 catch 会被误报成无痕。
    const usesVar = varName
      ? new RegExp(`(^|[^.\\w$])${varName.replace(/\$/g, '\\$')}(?![\\w$])`).test(bodyMasked)
      : false;

    // 块内有效代码行（去掉空白和注释）
    const codeLines = bodyMasked.split('\n').map(s => s.trim()).filter(Boolean);
    const rawLines = bodyRaw.split('\n').map(s => s.trim()).filter(Boolean);

    let severity = null, kind = '', why = '';

    if (codeLines.length === 0) {
      severity = 'high';
      kind = '空 catch / 只有注释';
      why = '异常被完全丢弃。这条通道失败时，线上不会有任何痕迹';
    } else if (!usesVar && varName) {
      // 有兜底逻辑但不用异常：降级生效了但不知道原因
      const hasControl = /\b(return|throw)\b/.test(bodyMasked);
      // 注意：这里的最高级别是 high，不是 critical。
      // `catch (e) { return null; }` 只是"可能断链"，不是"可证必错"。
      // critical 这个级别要留给静态就能证明必崩的（类型误用那种），
      // 否则报告第一屏永远是"不能上线"，喊三次以后就没人看了。
      severity = hasControl ? 'high' : 'medium';
      kind = hasControl ? '兜底 + return（断链风险）' : '有兜底但未引用异常';
      why = hasControl
        ? 'catch 里直接 return，等于把这个分支的后续逻辑整段跳过。一旦这里出错，客户拿到的是兜底结果，而判断链从中间断掉了 —— 线上那次 `_isSale7.test` 就是这么丢掉后面三条分支的'
        : '兜底逻辑覆盖了失败，但失败原因没有留下。同一段代码反复降级时，没人会发现';
    }

    if (!severity) continue;

    findings.push({
      rule: id,
      severity,
      confidence: 'high',
      file,
      line: ln,
      evidence: lineAt(lines, ln),
      message: `${kind}${varName ? `（catch (${varName})）` : '（无绑定变量）'}`,
      why,
      fix: varName && !usesVar
        ? `在兜底逻辑前加一行留痕：F.note('${file.includes('/') ? file.split('/').pop() : file}:L${ln}', ${varName})`
        : `给这个 catch 加一行留痕，或至少 \`if (process.env.KF_TRACE) console.warn(...)\``,
      bodyLines: rawLines.slice(0, 3).map(s => s.slice(0, 80)),
    });
  }
  return findings;
}
