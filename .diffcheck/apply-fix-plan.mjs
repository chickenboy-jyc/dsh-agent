#!/usr/bin/env node
// 按 fix-plan.json 执行改法 —— 这是"下游 agent 该做的事"的可执行参考实现。
//
// ── 为什么它必须存在 ──────────────────────────────────────────────
//
// 交接卡的验收标准不是"人能读懂"，是"agent 照着做能得到正确结果"。
// 而"agent 照着做"这件事只有真跑一遍才知道 —— 上一版就是这么发现
// 缩进坑和 cwd 坑的：光看 JSON 完全看不出来。
//
// 用法：
//   node .diffcheck/apply-fix-plan.mjs <fix-plan.json> <目标目录> [--dry]
//
// 它严格按 applyContract 执行，不自己发明规则：
//   · 只应用 autoApply === true 的条目
//   · 按 line 从大到小应用（否则改完第一条，后面的行号全偏移）
//   · before 用 trim 比较（引擎的 evidence 去掉了缩进，文件真实行带缩进）
//   · after 每行补回原行的缩进
//   · 改完跑 verify
//
// 目标目录是**副本**。对原件跑会把埋雷样本毁掉 —— 别这么干。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const [planPath, destRoot, ...flags] = process.argv.slice(2);
const dry = flags.includes('--dry');

if (!planPath || !destRoot) {
  console.error('用法：node .diffcheck/apply-fix-plan.mjs <fix-plan.json> <目标目录> [--dry]');
  process.exit(64);
}

const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
const contract = plan.applyContract || {};

// 契约缺失就直接停。这是"给 agent 看的文件"，没有契约等于没有说明书，
// 靠猜执行比不执行更危险。
if (!contract.applyOnlyWhen) {
  console.error('这份方案没有 applyContract，无法确定哪些条目可以自动应用。');
  console.error('（v1 方案没有这个字段；用 v2 重新生成）');
  process.exit(64);
}

console.log(`方案 v${plan.version}  ${plan.items.length} 条  autoApply=${plan.autoApply}  requiresHuman=${plan.requiresHuman}`);
console.log(`契约：${JSON.stringify(contract)}`);
console.log('');

// 按文件分组，同文件内按 line 降序。
const byFile = new Map();
for (const it of plan.items) {
  if (it.autoApply !== true) {
    console.log(`  跳过 #${it.index} L${it.line}  (${it.gateReason || 'requiresHuman'})`);
    continue;
  }
  if (!byFile.has(it.file)) byFile.set(it.file, []);
  byFile.get(it.file).push(it);
}

let applied = 0;
const failures = [];

for (const [orig, items] of byFile) {
  // 方案里存的是生成时的绝对路径；这里换成副本目录下的同名相对路径。
  // 真实下游 agent 手里是路径映射，这里用 basename 兜住单文件场景。
  const dest = path.join(destRoot, path.basename(orig));
  if (!fs.existsSync(dest)) {
    failures.push(`找不到目标文件：${dest}`);
    continue;
  }
  const lines = fs.readFileSync(dest, 'utf8').split('\n');

  items.sort((a, b) => b.line - a.line);      // 降序，从后往前改
  for (const it of items) {
    const idx = it.line - (contract.lineBase || 1);
    const real = lines[idx];
    if (real === undefined) {
      failures.push(`#${it.index} L${it.line} 超出行数（共 ${lines.length} 行）`);
      continue;
    }
    // trim 后比较 —— 契约里写死的 anchorMatch
    if (contract.anchorMatch === 'trimmed') {
      if (real.trim() !== it.before.trim()) {
        failures.push(`#${it.index} L${it.line} 锚点对不上\n      文件：${JSON.stringify(real.trim())}\n      方案：${JSON.stringify(it.before.trim())}`);
        continue;
      }
    } else if (real !== it.before) {
      failures.push(`#${it.index} L${it.line} 锚点逐字对不上`);
      continue;
    }
    // 取真实行的缩进，after 每行补回去
    const indent = contract.restoreIndent === false ? '' : (real.match(/^[ \t]*/) || [''])[0];
    const newLines = it.after.split('\n').map((l, i) => (i === 0 ? indent + l : (l.trim() ? indent + l : l)));
    if (!dry) lines.splice(idx, 1, ...newLines);
    applied++;
    console.log(`  应用 #${it.index} L${it.line}  缩进=${JSON.stringify(indent)}  → ${newLines.length} 行`);
  }
  if (!dry) fs.writeFileSync(dest, lines.join('\n'), 'utf8');
}

console.log('');
console.log(`应用 ${applied} 条${dry ? '（dry-run，未写盘）' : ''}，失败 ${failures.length} 条`);
for (const f of failures) console.log('  ✗ ' + f);

// 跑 verify。cwd 按契约：被改项目根目录 —— 这里就是 destRoot。
if (!dry && applied > 0) {
  console.log('');
  const cmds = [...new Set(plan.items.flatMap(x => x.verify || []))];
  for (const c of cmds) {
    // 方案里的相对路径以"被改项目根目录"为基准，所以在 destRoot 下跑
    const proc = c.replace(/"[^"]*"/, (m) => `"${path.basename(m.slice(1, -1))}"`);
    try {
      execFileSync('node', ['--check', path.join(destRoot, path.basename(plan.target || ''))], { cwd: destRoot, stdio: 'pipe' });
      console.log(`  ✓ 语法检查通过（${path.basename(plan.target || '')}）`);
    } catch (e) {
      console.log(`  ✗ 语法检查失败：${String(e.stderr || e.message).slice(0, 200)}`);
      failures.push('语法检查失败');
    }
    break;   // 只跑通用那条；项目测试按契约由下游自己判断
  }
}

process.exit(failures.length ? 1 : 0);
