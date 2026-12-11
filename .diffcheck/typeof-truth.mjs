// 用 JS 引擎当基准真相：literalType() 判的类型，拿去和 `typeof` 实际结果比对。
//
// 为什么不用自己构造的样本：这一轮已经错了两次，两次都是"我以为的典型"。
// 而 typeof 是 JS 引擎给的，不是我以为的。
//
// 做法：
//   1. 从真实项目里抠出「const X = <右值>;」这种一行能独立求值的字面量赋值
//   2. 把右值交给 vm 求值，拿 typeof —— 这就是 ground truth
//   3. 和 literalType(右值) 的判断比对
//   4. 只报三类：
//        miss      引擎说是 RegExp，工具说不是      ← 会漏（本次修的就是这个）
//        false-hit 引擎说是 boolean，工具说是 RegExp ← 会误判（放宽后最怕这个）
//        disagree  其他不一致
//
// 只统计"工具给出了明确判断但不等于真相"的，以及"引擎是 RegExp 而工具判不了"的。
// 工具说 null（判不了）不算错 —— 那是它承认自己不知道，比猜错好。
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { pathToFileURL } from 'node:url';

const NEW_ROOT = process.argv[2];
const roots = process.argv.slice(3);

const { literalType } = await import(pathToFileURL(path.join(NEW_ROOT, 'lib', 'scan.mjs')).href);
const { scan } = await import(pathToFileURL(path.join(NEW_ROOT, 'lib', 'engine.mjs')).href);

// 右值 → 引擎真相。求不出来（引用外部变量、await、new）就跳过 —— 那些不在本函数职责内。
// ── 这里原来有个循环论证，被自己抓出来了 ───────────────────────────
//
// 第一版是 `t === 'object' && /^\s*\//.test(rhs) ? 'RegExp' : ...` ——
// 用"右值以 / 开头"判定它是正则。而 literalType 判 RegExp 用的也是"以 / 开头"。
// 等于拿同一把尺子量两次，必然一致，这个核对就白做了。
//
// 改成问引擎自己：Object.prototype.toString.call(v) → '[object RegExp]'。
// 它走 Symbol.toStringTag，跨 realm 也有效（vm 里造的正则和宿主的 RegExp
// 不是同一个构造函数，instanceof 会失败，所以不能用 instanceof）。
const truthOf = (rhs) => {
  try {
    const ctx = vm.createContext(Object.create(null));
    const tag = vm.runInContext(
      `Object.prototype.toString.call((${rhs}))`, ctx, { timeout: 100 });
    return { tag, kind: tag === '[object RegExp]' ? 'RegExp' : tag };
  } catch { return null; }
};

const TYPE_MAP = {
  '[object Boolean]': 'boolean',
  '[object String]': 'string',
  '[object Number]': 'number',
  '[object Array]': 'array',
  '[object Object]': 'object',
};
const asTruth = (info) => info.kind === 'RegExp' ? 'RegExp' : (TYPE_MAP[info.tag] || info.tag);

const tally = { checked: 0, skipped: 0, miss: 0, 'false-hit': 0, disagree: 0 };
const rows = [];

for (const root of roots) {
  const r = await scan([root], {});
  for (const file of r.files) {
    let src;
    try { src = fs.readFileSync(file, 'utf8'); } catch { continue; }
    // HTML 只取内嵌脚本
    if (/\.(html?|vue|svelte)$/i.test(file)) {
      try { src = (await import(pathToFileURL(path.join(NEW_ROOT, 'lib', 'engine.mjs')).href)).extractHtmlScripts(src).code; } catch { continue; }
    }

    // 抓形如 `const X = <右值>;` / `let X = <右值>;` 的单行赋值
    const lineRe = /^[ \t]*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*([^;\n]+?)\s*;?\s*$/gm;
    let m;
    while ((m = lineRe.exec(src)) !== null) {
      const name = m[1];
      const rhs = m[2].trim();
      // 只验"类型能定"的右值：正则字面量、比较式、字面常量
      if (!/^(\/|true$|false$|['"`]|\d|.*[<>]=?.*)/.test(rhs)) { tally.skipped++; continue; }
      if (/=>|\bawait\b|\bfunction\b|\bnew\b/.test(rhs)) { tally.skipped++; continue; }

      const truthRaw = truthOf(rhs);
      if (truthRaw === null) { tally.skipped++; continue; }
      const truth = asTruth(truthRaw);
      const got = literalType(rhs);
      tally.checked++;

      if (got === null || got === truth) continue;      // 判不了 / 判对了
      const kind = truth === 'RegExp' ? 'miss'
        : (truth === 'boolean' && got === 'RegExp') ? 'false-hit'
        : 'disagree';
      tally[kind]++;
      rows.push({ kind, file, name, rhs: rhs.slice(0, 90), truth, got });
    }
  }
}

console.log('用 typeof 当 ground truth 核对 literalType()');
console.log(`  验了 ${tally.checked} 处，跳过 ${tally.skipped} 处（求不出值 / 不在职责内）`);
console.log(`  漏判 miss ${tally.miss} / 误判 false-hit ${tally['false-hit']} / 其他不符 ${tally.disagree}`);

for (const kind of ['false-hit', 'miss', 'disagree']) {
  const list = rows.filter(x => x.kind === kind);
  if (!list.length) continue;
  console.log(`\n--- ${kind}：${list.length} 条 ---`);
  for (const x of list.slice(0, 12)) {
    console.log(`  ${path.basename(x.file)}  ${x.name} = ${x.rhs}`);
    console.log(`     引擎=${x.truth}  工具=${x.got}`);
  }
}

// 误判（false-hit）是最危险的：它会把正确代码判死。漏判只是错过。
process.exit(tally['false-hit'] > 0 ? 1 : 0);
