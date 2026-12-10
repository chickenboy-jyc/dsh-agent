#!/usr/bin/env node
// 从 runs/*/trace.ndjson 聚合真实消耗与结果分布。
//
// 为什么单独做一个脚本：README 里的 token 数字如果只能由我口述，
// 那它就是一个不可核对的断言。这个脚本让任何人都能重算一遍对账。
//
//   node bin/stats.mjs           汇总
//   node bin/stats.mjs --top 5   附上最大的 N 次

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RUNS = path.join(HERE, '..', 'runs');
const TOP = (() => {
  const i = process.argv.indexOf('--top');
  return i > -1 ? Number(process.argv[i + 1]) || 5 : 0;
})();

if (!fs.existsSync(RUNS)) {
  console.log('还没有任何运行记录（runs/ 不存在）。先跑一次：node bin/agent.mjs <路径>');
  process.exit(0);
}

// 读一份 ndjson。
//
// 原来写的是 try { ...读+解析+过滤... } catch { return [] } ——
// 于是"文件不存在"、"读不了"、"每一行都坏了"三种情况全变成"没有数据"，
// 而 README 里的 token 数字就是靠它算的：**统计脚本静默吃掉坏数据，
// 我再拿它的输出当证据**。工具扫自己时报的正是这一处。
const read = (p) => {
  let text;
  try {
    text = fs.readFileSync(p, 'utf8');
  } catch (e) {
    // 不存在 = 这份运行没有这个文件，是正常情况；其它错误要吵出来
    if (e.code === 'ENOENT') return [];
    console.warn(`[stats] 读不了 ${p}：${e.message}（这份运行的统计会不准）`);
    return [];
  }
  const lines = text.trim().split('\n').filter(Boolean);
  const out = [];
  let bad = 0;
  for (const l of lines) {
    try { out.push(JSON.parse(l)); } catch { bad++; }
  }
  if (bad) console.warn(`[stats] ${p} 有 ${bad} 行解析失败，已跳过（统计会偏低）`);
  return out;
};

const rows = [];
for (const name of fs.readdirSync(RUNS)) {
  const dir = path.join(RUNS, name);
  let st;
  try { st = fs.statSync(dir); } catch { continue; }
  if (!st.isDirectory()) continue;

  const lines = read(path.join(dir, 'trace.ndjson'));
  if (!lines.length) continue;

  const head = lines[0]?.meta || {};
  const last = lines.filter(l => l.usageSoFar).pop();
  const u = last?.usageSoFar || { prompt: 0, completion: 0, calls: 0 };

  rows.push({
    name,
    mode: head.mode || (/mock/i.test(name) ? 'mock' : 'unknown'),
    target: head.target || '',
    in: u.prompt || 0,
    out: u.completion || 0,
    calls: u.calls || 0,
    hasFinal: lines.some(l => l.kind === 'final'),
    domains: lines.filter(l => l.kind === 'decide' && l.domain).length,
    events: lines.length,
  });
}

const sum = (a) => ({
  n: a.length,
  in: a.reduce((x, r) => x + r.in, 0),
  out: a.reduce((x, r) => x + r.out, 0),
  calls: a.reduce((x, r) => x + r.calls, 0),
});

const pad = (s, n) => String(s).padEnd(n);
const num = (s, n) => String(s).padStart(n);

const real = rows.filter(r => r.mode === 'real');
const mock = rows.filter(r => r.mode !== 'real');

console.log('');
console.log(`运行记录 ${rows.length} 条（有 final 事件 ${rows.filter(r => r.hasFinal).length} 条）`);
console.log('');
console.log(pad('模式', 10) + num('次数', 6) + num('输入', 10) + num('输出', 10) + num('合计', 11) + num('模型调用', 10) + num('均摊/调用', 12));
console.log('-'.repeat(59));
for (const [label, arr] of [['真实', real], ['预演', mock], ['合计', rows]]) {
  const s = sum(arr);
  console.log(
    pad(label, 10) + num(s.n, 6) + num(s.in, 10) + num(s.out, 10) +
    num(s.in + s.out, 11) + num(s.calls, 10) + num(s.calls ? Math.round((s.in + s.out) / s.calls) : 0, 12)
  );
}

// 成功 / 失败分开算：混在一起会让"平均成本"看起来比实际低
const okReal = real.filter(r => r.hasFinal && r.in > 0);
const badReal = real.filter(r => !r.hasFinal || r.in === 0);
if (okReal.length) {
  const s = sum(okReal);
  console.log('');
  console.log(`真实且有结果：${s.n} 次 / 合计 ${s.in + s.out} tok / 均 ${Math.round((s.in + s.out) / s.n)}`);
}
if (badReal.length) {
  const s = sum(badReal);
  console.log(`真实但失败或降级：${s.n} 次 / 合计 ${s.in + s.out} tok（失败发生得早，所以烧得少）`);
}

if (TOP > 0) {
  console.log('');
  console.log(`最大的 ${TOP} 次：`);
  for (const r of [...rows].sort((a, b) => (b.in + b.out) - (a.in + a.out)).slice(0, TOP)) {
    console.log(`  ${pad(r.name, 28)} 入 ${num(r.in, 7)} 出 ${num(r.out, 7)} = ${num(r.in + r.out, 8)}`);
  }
}

// 域数分布：这是"拆域稳不稳定"的唯一量化依据
const dist = {};
for (const r of real) dist[r.domains] = (dist[r.domains] || 0) + 1;
console.log('');
console.log('真实运行的拆域数量分布（同一份 prompt 会拆出不同数量）：');
for (const k of Object.keys(dist).sort((a, b) => a - b)) {
  console.log(`  ${num(k, 2)} 个域：${dist[k]} 次`);
}
console.log('');
