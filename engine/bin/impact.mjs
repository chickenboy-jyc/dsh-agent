#!/usr/bin/env node
// 改动影响面：告诉我你改了哪几行，我告诉你它落在什么函数里。
//
// 存在的理由：第二个必问是"哪条分支从来没跑过"。
// 这个问题你常常答"不知道" —— 不是不想答，是没人告诉你这次动了多大的东西。
// 这个脚本把"动了多大"直接摆出来：函数多长、多少 return、多少分支、周围几个 catch。
//
// 用法：
//   node bin/impact.mjs <文件> <行号> [行号...]
//   node bin/impact.mjs <文件> --diff        # 用 git diff 自动取改动行

import fs from 'node:fs';
import { execSync } from 'node:child_process';
import { readLines, maskSource, matchBracket, buildLineIndex } from '../lib/scan.mjs';

const [file, ...rest] = process.argv.slice(2);
if (!file) { console.error('用法：node bin/impact.mjs <文件> <行号...> | --diff'); process.exit(1); }

const src = fs.readFileSync(file, 'utf8');
const lines = readLines(src);
const masked = maskSource(src);
const lineOf = buildLineIndex(src);

// 收集函数边界
function collectFunctions() {
  const pats = [
    /\bfunction\s+([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{/g,
    /\b([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?function\s*\([^)]*\)\s*\{/g,
    /\b([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\([^)]*\)\s*=>\s*\{/g,
    /\b([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\([^)]*\)\s*=>\s*\{/g,
  ];
  const out = [];
  const seen = new Set();
  for (const re of pats) {
    let m;
    while ((m = re.exec(masked)) !== null) {
      const braceIdx = masked.indexOf('{', m.index + m[0].length - 1);
      if (braceIdx < 0 || seen.has(braceIdx)) continue;
      seen.add(braceIdx);
      const closeIdx = matchBracket(masked, braceIdx);
      if (closeIdx < 0) continue;
      const body = masked.slice(braceIdx + 1, closeIdx);
      out.push({
        name: m[1],
        start: lineOf(m.index),
        end: lineOf(closeIdx),
        span: lineOf(closeIdx) - lineOf(m.index) + 1,
        returns: (body.match(/\breturn\b/g) || []).length,
        branches: (body.match(/\b(?:if\s*\(|case\s+)/g) || []).length,
        catches: (body.match(/\bcatch\s*\(/g) || []).length,
        emptyCatches: (body.match(/\bcatch\s*\([^)]*\)\s*\{\s*\}/g) || []).length,
      });
    }
  }
  return out;
}

// 取改动行
let targetLines = [];
if (rest[0] === '--diff') {
  try {
    const diff = execSync(`git diff -U0 -- "${file}"`, { encoding: 'utf8' });
    for (const m of diff.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
      const start = parseInt(m[1], 10);
      const count = m[2] === undefined ? 1 : parseInt(m[2], 10);
      for (let i = 0; i < Math.max(count, 1); i++) targetLines.push(start + i);
    }
  } catch {
    console.error('git diff 取不到（文件可能不在 git 里），请直接给行号');
    process.exit(2);
  }
} else {
  targetLines = rest.map(n => parseInt(n, 10)).filter(n => n > 0);
}

if (!targetLines.length) { console.error('没有改动行'); process.exit(1); }

const fns = collectFunctions();
const byFn = new Map();

for (const ln of targetLines) {
  const f = fns
    .filter(x => ln >= x.start && ln <= x.end)
    .sort((a, b) => a.span - b.span)[0];   // 最内层
  if (!f) {
    if (!byFn.has('__top__')) byFn.set('__top__', { fn: null, lines: [] });
    byFn.get('__top__').lines.push(ln);
    continue;
  }
  const key = f.name + ':' + f.start;
  if (!byFn.has(key)) byFn.set(key, { fn: f, lines: [] });
  byFn.get(key).lines.push(ln);
}

const bar = '─'.repeat(60);
console.log('');
console.log(bar);
console.log(`改动影响面  ${file}`);
console.log(bar);
console.log(`改动 ${targetLines.length} 行，落在 ${byFn.size} 个位置`);
console.log('');

for (const { fn, lines: ls } of byFn.values()) {
  if (!fn) {
    console.log(`· 顶层 / 函数外  ${ls.length} 行  (L${ls[0]}…L${ls[ls.length - 1]})`);
    console.log('');
    continue;
  }
  const flags = [];
  if (fn.span > 200) flags.push(`${fn.span} 行`);
  if (fn.returns > 15) flags.push(`${fn.returns} 个 return`);
  if (fn.branches > 60) flags.push(`${fn.branches} 个分支`);
  console.log(`· ${fn.name}()  L${fn.start}–L${fn.end}`);
  console.log(`  本次改动 ${ls.length} 行：L${ls.slice(0, 8).join(', L')}${ls.length > 8 ? ' …' : ''}`);
  console.log(`  这个函数体量：${fn.span} 行 / ${fn.returns} 个 return / ${fn.branches} 个分支 / ${fn.catches} 个 catch`);
  if (flags.length) console.log(`  ⚠ 已超出人工可验证范围：${flags.join(' / ')}`);
  if (fn.catches) {
    console.log(`  ⚠ 函数内有 ${fn.catches} 个 catch${fn.emptyCatches ? `，其中 ${fn.emptyCatches} 个是空的` : ''} —— 这里出的错可能不留痕`);
  }
  console.log('');
}

console.log(bar);
console.log('现在回答那三个问题：');
console.log('  1. 你改的这几行，失败了客户会看到什么？');
console.log(`  2. 这个函数有 ${[...byFn.values()].filter(x => x.fn).reduce((a, x) => a + x.fn.branches, 0)} 个分支，哪几个是这次新动、但之前从没跑过的？`);
console.log('  3. 这里面的判断，什么情况下会变成假的？');
console.log(bar);
console.log('');
