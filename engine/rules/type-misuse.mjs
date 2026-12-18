// 规则：类型误用 —— 把布尔/数字/字符串当正则或数组用
// 这是最值钱的一条：线上出过一次 `_isSale7.test is not a function`
// 特征是"静态就能抓、运行时必崩、且被 catch 吞掉"
//
// 控假阳性三道闸（都必要，缺一类就是几百条噪音）：
//   1) 只认字面量/确定形态的声明，推断不出类型就跳过
//   2) 按作用域比对：只用"同一函数内"或"顶层"的声明，短变量名不跨函数混用
//   3) 形参同名直接跳过（形参从哪来，静态不知道）

import {
  readLines, maskSource, buildLineIndex, lineAt, literalType, MEMBERS, CLOSED_TYPES, TYPE_CN,
  buildScopes, makeScopeIndex, readExpression,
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
  // `let msg;` 这种「声明了但没初始化」的也必须收进来。
  // 上面那条 headRe 要求名字后面有 `=`，于是 `let msg;` 整个不进 decls ——
  // 后果：本作用域里没有 msg 的声明，作用域链就往外找，拿到外层同名 const 的类型来判，
  // 判出一个假阳性。实测（豆芽 dshClient.js:471）：`let msg; try { msg = JSON.parse(line) }`，
  // 外层另一个函数里有 `const msg = String(...)` → 报「msg 声明为字符串，却被当作有 .method 的对象使用」16 条。
  // 正确的语义：`let msg;` 就是「这个名字在本作用域不可判」→ type:null → 整个名字不判。
  const bareRe = /\b(const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?=[;,)\n])/g;
  while ((m = bareRe.exec(masked)) !== null) {
    decls.push({ name: m[2], offset: m.index, line: lineOf(m.index), type: null, rhs: '(无初始化)' });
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

  // 作用域查询建索引：这两处查询原来都是线性扫全部作用域，用法一多就是几十秒
  const scopeIdx = makeScopeIndex(scopes);
  const isTopLevel = (offset) => scopeIdx.innerAt(offset) === null;

  const findings = [];
  // 一次扫全文找出所有 `名字.成员` 用法，再按名字分派。
  //
  // 原来是"每个声明名字各扫一遍全文"：`for (const [name, ds] of byName)` 里 new 一个
  // 正则去 exec(masked)。一个 10MB 的 smoke dump 上声明几千个名字，就是几千遍全文正则，
  // 实测这个文件要 96 秒 —— 整个工具卡死的真正原因。合成一遍之后同文件不到 1 秒。
  //
  // 语义完全等价：原来那个正则 `(^|[^.\w$])name\.member` 与这里
  // `(^|[^.\w$])(名字)\.(成员)` 随后按名字查表，匹配集合与匹配位置都一样。
  const useAllRe = /(^|[^.\w$])([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)/g;
  let u;
  while ((u = useAllRe.exec(masked)) !== null) {
    const name = u[2];
    const ds = byName.get(name);
    if (!ds) continue;               // 没声明过这个名字 → 不归这条规则管
    {
      const member = u[3];
      const useOffset = u.index + u[1].length;
      lastStats.usagesChecked++;

      // 闸 2：作用域链 —— 从最内层往外找，找到第一处声明就停
      const chain = scopeIdx.chainAt(useOffset);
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
      const typeCn = TYPE_CN[type] || type;
      // 档位由"这个结论能不能证明"决定，不由"问题看起来多严重"决定。
      //
      // 原始值：挂不上自定义属性，规范里成员也封闭 → 不在表里就是真不存在 → 必崩。
      // 对象：两种可能都真实（表不全 / 使用者自己挂了属性）→ 只报 medium。
      // 实测代价（2026-12-11）：把 Date 的 getDay/setDate 报成 critical，
      // 而它们都是标准方法、那三行代码完全正确，只是表里漏了。
      const provable = CLOSED_TYPES.has(type);
      findings.push({
        rule: id,
        severity: provable ? 'critical' : 'medium',
        confidence: provable ? 'high' : 'low',
        file,
        line,
        evidence: lineAt(lines, line),
        message: `\`${name}\` 声明为${typeCn}，却被当作有 \`.${member}\` 的对象使用`,
        why: provable
          ? `${typeCn}没有 \`.${member}\`（原始值挂不上自定义属性，不在规范里就是不存在），`
            + '这行必抛 TypeError；如果外层有 try/catch，会被静默吞掉，后面的分支全部不执行'
          : `${typeCn}上没有 \`.${member}\` 这个标准方法。但**定不了"必崩"**：`
            + `① 本规则的类型成员表不全（${typeCn}的标准成员远不止表里这些）；`
            + '② 对象可以自己挂属性（`obj.foo = 1` 是合法 JS）。'
            + '要判断只能看这一段代码本身 —— 如果这个变量确实是标记的类型，那就是类型配错了',
        fix: provable
          ? '改调用方式，或把这个变量改成它真正需要的类型'
          : '先确认这个变量在运行时的真实类型：是类型配错就改类型，是这个对象本来就该有这个方法就查一下为什么这里是另一个类型',
        decl: eff.map(s => `L${s.line}: = ${s.rhs}`).join(' / '),
      });
    }
  }
  return findings;
}
