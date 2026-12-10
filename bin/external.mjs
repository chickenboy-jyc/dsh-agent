#!/usr/bin/env node
// 外部检查器入口：把 oxlint / eslint 的结果接进这套东西。
//
// 用法：
//   node bin/external.mjs <路径> [--checker oxlint,eslint] [--json] [--limit N]
//
// 退出码的语义**必须固定**，否则接进 CI 又是靠猜：
//   0 = 跑成了，且没发现
//   1 = 跑成了，发现了问题（便于 CI 拦截）
//   2 = 没跑成（没装 / 路径错 / 输出坏了）—— 这不是"没问题"，必须人工介入
//
// 为什么把 0 和 2 分开：这正是外部工具搞混的地方。
// oxlint 在发现问题时退出码是 0（warn 级），靠它区分"有问题"和"没问题"不可能。
// 所以这里自己定义：跑成没跑成看能不能拿到可信输出，有没有问题看诊断条数。

import path from 'node:path';
import fs from 'node:fs';
import { ADAPTERS, runExternal } from '../engine/lib/external.mjs';

const args = process.argv.slice(2);
const target = path.resolve(args.find(a => !a.startsWith('--')) || '.');
const asJson = args.includes('--json');
const limitIdx = args.indexOf('--limit');
const limit = limitIdx >= 0 ? Number(args[limitIdx + 1]) : 40;

const cIdx = args.indexOf('--checker');
const wanted = cIdx >= 0
  ? args[cIdx + 1].split(',').map(s => s.trim()).filter(Boolean)
  : Object.keys(ADAPTERS);

if (!fs.existsSync(target)) {
  console.error(`路径不存在：${target}`);
  process.exit(2);
}

const results = [];
for (const name of wanted) {
  if (!ADAPTERS[name]) {
    results.push({ ok: false, checker: name, reason: `不支持的检查器：${name}（可用：${Object.keys(ADAPTERS).join(', ')}）` });
    continue;
  }
  results.push(runExternal(name, target));
}

// JSON 模式：给程序用，原样交出，不做裁剪（裁剪由调用方决定）
if (asJson) {
  console.log(JSON.stringify({
    target,
    results: results.map(r => ({
      checker: r.checker, ok: r.ok, via: r.via, reason: r.reason,
      scannedFiles: r.scannedFiles, rulesLoaded: r.rulesLoaded,
      summary: r.summary, diagnostics: r.diagnostics,
    })),
  }, null, 2));
  const anyFail = results.some(r => !r.ok);
  const anyHit = results.some(r => r.ok && (r.diagnostics || []).length);
  process.exit(anyFail ? 2 : (anyHit ? 1 : 0));
}

// 人类可读模式
console.log(`目标 ${target}`);
console.log('');
let notRun = [];

for (const r of results) {
  if (!r.ok) {
    // 没跑成要单独说清楚，且**绝不能**混进"0 条"里
    console.log(`✗ ${r.checker} 没跑成：${r.reason}`);
    notRun.push(r);
    continue;
  }
  const sev = r.summary.bySeverity;
  const sevText = Object.entries(sev).map(([k, v]) => `${k} ${v}`).join(' / ') || '无';
  console.log(`${r.checker}  扫 ${r.scannedFiles} 个文件，${r.rulesLoaded ?? '?'} 条规则 → ${r.summary.total} 条（${sevText}）`);
  const list = (r.diagnostics || []).slice(0, limit);
  for (const d of list) {
    const rel = d.file ? path.relative(target, d.file) || path.basename(d.file) : '?';
    console.log(`  ${rel}:${d.line}  [${d.severity}] ${d.rule}`);
    console.log(`    ${d.message}`);
    if (d.fix) console.log(`    → ${d.fix}`);
  }
  if ((r.diagnostics || []).length > limit) {
    console.log(`  …… 还有 ${r.diagnostics.length - limit} 条（--limit 可调）`);
  }
  console.log('');
}

if (notRun.length) {
  console.log(`有 ${notRun.length} 个检查器没跑成：${notRun.map(r => r.checker).join('、')}`);
  console.log('**这不算"没问题"，这一类等于没查。**');
  process.exit(2);
}

const total = results.reduce((n, r) => n + (r.diagnostics || []).length, 0);
if (!total) {
  console.log('全部检查器都跑成了，没发现问题。');
  process.exit(0);
}
console.log(`合计 ${total} 条。`);
process.exit(1);
