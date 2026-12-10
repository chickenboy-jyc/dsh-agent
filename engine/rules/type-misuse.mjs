// 规则：类型误用 —— 把布尔/数字/字符串当正则或数组用
// 这是最值钱的一条：线上出过一次 `_isSale7.test is not a function`
// 特征是"静态就能抓、运行时必崩、且被 catch 吞掉"
//
// 控假阳性三道闸（都必要，缺一类就是几百条噪音）：
//   1) 只认字面量/确定形态的声明，推断不出类型就跳过
//   2) 按作用域比对：只用"同一函数内"或"顶层"的声明，短变量名不跨函数混用
//   3) 形参同名直接跳过（形参从哪来，静态不知道）

import {
  readLines, maskSource, buildLineIndex, lineAt, literalType, MEMBERS, TYPE_CN,
  buildScopes, innermostScope, scopesContaining, readExpression,
} from '../lib/scan.mjs';

export const id = 'type-misuse';
export const title = '把变量当成它不可能是的类型用';

export const lastStats = { decls: 0, skippedLet: 0, usagesChecked: 0, skippedScope: 0 };

export function run(file, src) {
  const masked = maskSource(src);
  const lines = readLines(src);
  const lineOf = buildLineIndex(src);
  const scopes = buildScopes(masked);

  lastStats.decls = 0; lastStats.skippedLet = 0;
  lastStats.usagesChecked = 0; lastStats.skippedScope = 0; lastStats.skippedAmbiguous = 0;

  // 1) 收集声明。分两种：
  //    type 有值  → 类型确定，可以判
  //    type 为 null → 这个"名字"在这个作用域里不可判（let/var 可重新赋值、
  //                   for-of 循环变量、解构、三元/未知调用）
  //    只要同一作用域里出现过一个 null，这个名字就整体不判 ——
  //    这是"宁可漏，不可假"的具体实现。
  const decls = [];  // {name, offset, line, type|null, rhs}
  const headRe = /\b(const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*/g;
  let m;
  while ((m = headRe.exec(masked)) !== null) {
    const kind = m[1];
    const name = m[2];
    if (kind !== 'const') { lastStats.skippedLet++; decls.push({ name, offset: m.index, line: lineOf(m.index), type: null, rhs: `(${kind})` }); continue; }
    const rhsRaw = readExpression(src, m.index + m[0].length);
    const t = literalType(rhsRaw);
    decls.push({ name, offset: m.index, line: lineOf(m.index), type: t, rhs: rhsRaw.trim().slice(0, 60) });
  }
  // for (const c of list) / for (const k in obj)
  const forOfRe = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s+(?:of|in)\b/g;
  while ((m = forOfRe.exec(masked)) !== null) {
    decls.push({ name: m[1], offset: m.index, line: lineOf(m.index), type: null, rhs: '(for-of)' });
  }
  // 解构：const { a, b } = / const [x, y] =
  const destrRe = /\b(?:const|let|var)\s*[\[{]([^\]}\n]*)[\]}]/g;
  while ((m = destrRe.exec(masked)) !== null) {
    for (const part of m[1].split(',')) {
      const id = part.trim().split(/[=:]/)[0].trim();
      if (/^[A-Za-z_$][\w$]*$/.test(id)) {
        decls.push({ name: id, offset: m.index, line: lineOf(m.index), type: null, rhs: '(解构)' });
      }
    }
  }
  lastStats.decls = decls.filter(d => d.type).length;

  const byName = new Map();
  for (const d of decls) {
    if (!byName.has(d.name)) byName.set(d.name, []);
    byName.get(d.name).push(d);
  }

  const isTopLevel = (offset) => innermostScope(scopes, offset) === null;

  const findings = [];
  for (const [name, ds] of byName) {
    const esc = name.replace(/\$/g, '\\$');
    const useRe = new RegExp(`(^|[^.\\w$])${esc}\\.([A-Za-z_$][\\w$]*)`, 'g');
    let u;
    while ((u = useRe.exec(masked)) !== null) {
      const member = u[2];
      const useOffset = u.index + u[1].length;
      lastStats.usagesChecked++;

      // 闸 2：作用域链 —— 从最内层往外找，找到第一处声明就停
      const chain = scopesContaining(scopes, useOffset);
      if (chain.some(s => s.params.has(name))) { lastStats.skippedScope++; continue; }  // 闸 3：形参
      let eff = [];
      for (const s of chain) {
        const cand = ds.filter(d => d.offset > s.start && d.offset < s.end);
        if (cand.length) { eff = cand; break; }
      }
      if (!eff.length) {
        // 只有"用法本身在顶层"时才看顶层声明。
        // 用法在某个函数里、但找不到它的声明 → 不判（可能来自形参解构、外部注入、
        // 或我没识别出来的作用域）。这里必须闭嘴，不能退回全文件猜。
        if (chain.length === 0) eff = ds.filter(d => isTopLevel(d.offset));
        else { lastStats.skippedScope++; continue; }
      }

      const types = new Set(eff.map(d => d.type));
      // 同名在同一个作用域里还有"不可判"的声明（let / for-of / 解构 / 未知调用）→ 不判
      if (types.has(null)) { lastStats.skippedAmbiguous++; continue; }
      if (types.size !== 1) { lastStats.skippedScope++; continue; }   // 闸 1：同名多类型不判
      const type = [...types][0];
      if (type === 'function') continue;

      const allowed = MEMBERS[type];
      if (!allowed) continue;
      if (allowed.has(member)) continue;

      const line = lineOf(useOffset);
      findings.push({
        rule: id,
        severity: 'critical',
        confidence: 'high',
        file,
        line,
        evidence: lineAt(lines, line),
        message: `\`${name}\` 声明为${TYPE_CN[type] || type}，却被当作有 \`.${member}\` 的对象使用`,
        why: `${TYPE_CN[type] || type} 没有 \`.${member}\` 方法，这行必抛 TypeError；如果外层有 try/catch，会被静默吞掉，后面的分支全部不执行`,
        fix: `改调用方式，或把这个变量改成它真正需要的类型`,
        decl: eff.map(s => `L${s.line}: = ${s.rhs}`).join(' / '),
      });
    }
  }
  return findings;
}
