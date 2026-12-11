// 差分核验：同一批语料，用「回填前的引擎」和「回填后的引擎」各跑一遍，逐条比对。
//
// 为什么不用我自己构造的样本：这一轮我已经错过两次 ——
//   ① 修 scan.mjs 时只想 `<\/script>/g` 一个样本，没想到 flag 字符集
//   ② 构造 type-misuse 样本时一直用 `re.test()` 的返回值，而那不在规则追踪范围里，
//      于是"没抓到"被我读成"d 标志导致漏报"，实际是样本本身不成立
// 样本是"我以为的典型"，差分是"实际发生了什么"。后者不需要我猜。
//
// 关注三个方向，危险程度递减：
//   A. old 报、new 不报  → **新增漏报**，最危险（原本能抓的现在抓不到了）
//   B. new 报、old 不报  → 新增命中，要逐条看是真问题还是假警报
//   C. 都报但档位不同    → 要么是修对了，要么是判据被改松
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const OLD_ROOT = process.argv[2];
const NEW_ROOT = process.argv[3];
const roots = process.argv.slice(4);
if (!OLD_ROOT || !NEW_ROOT || !roots.length) {
  console.error('用法: node diff-two-engines.mjs <旧引擎目录> <新引擎目录> <目标...>');
  process.exit(64);
}

const load = async (dir) => {
  const e = await import(pathToFileURL(path.join(dir, 'lib', 'engine.mjs')).href);
  return e;
};
const oldE = await load(OLD_ROOT);
const newE = await load(NEW_ROOT);

// 指纹不含行号：改代码后行号会漂。用 规则 + 文件 + 归一化证据行。
const fp = (f) => {
  const ev = String(f.evidence || '').replace(/\s+/g, ' ').trim();
  return `${f.rule}|${path.basename(f.file)}|${ev}`;
};
const SEV = { low: 0, medium: 1, high: 2, critical: 3 };

const totals = { A: 0, B: 0, C: 0 };
const rows = [];

for (const root of roots) {
  let a, b;
  try { a = await oldE.scan([root], {}); } catch (e) { console.log(`跳过 ${root}（旧引擎跑不动）: ${e.message}`); continue; }
  try { b = await newE.scan([root], {}); } catch (e) { console.log(`跳过 ${root}（新引擎跑不动）: ${e.message}`); continue; }

  const om = new Map();
  for (const f of a.all) {
    const k = fp(f);
    // 同一指纹可能有重复（同一行多处），保留最高档
    if (!om.has(k) || SEV[f.severity] > SEV[om.get(k).severity]) om.set(k, f);
  }
  const nm = new Map();
  for (const f of b.all) {
    const k = fp(f);
    if (!nm.has(k) || SEV[f.severity] > SEV[nm.get(k).severity]) nm.set(k, f);
  }

  const files = path.basename(root);
  for (const [k, f] of om) {
    if (!nm.has(k)) { totals.A++; rows.push({ kind: 'A', root: files, f, note: '旧有新高无' }); }
    else {
      const g = nm.get(k);
      if (g.severity !== f.severity) {
        totals.C++;
        rows.push({ kind: 'C', root: files, f, note: `${f.severity} → ${g.severity}` });
      }
    }
  }
  for (const [k, f] of nm) {
    if (!om.has(k)) { totals.B++; rows.push({ kind: 'B', root: files, f, note: '新增命中' }); }
  }
}

const show = (kind, limit) => {
  const list = rows.filter(r => r.kind === kind);
  if (!list.length) return;
  console.log(`\n${'='.repeat(70)}\n${kind} 类：${list.length} 条\n${'='.repeat(70)}`);
  for (const r of list.slice(0, limit)) {
    console.log(`[${r.f.rule}/${r.f.severity}] ${r.f.file}:${r.f.line}  ${r.note}`);
    console.log(`    ${String(r.f.evidence).trim().slice(0, 150)}`);
    if (r.f.message) console.log(`    ${String(r.f.message).slice(0, 120)}`);
  }
  if (list.length > limit) console.log(`  …… 还有 ${list.length - limit} 条`);
};

console.log(`语料：${roots.length} 个目标`);
console.log(`A 新增漏报 ${totals.A} / B 新增命中 ${totals.B} / C 档位变化 ${totals.C}`);
show('A', 40);
show('B', 25);
show('C', 25);

// A 类存在就是回归。用退出码表达，别让人靠读输出判断。
process.exit(totals.A > 0 ? 1 : 0);
