#!/usr/bin/env node
// 运行环境体检 CLI：查「换了个环境，agent 变蠢」这一类。
// 判据全在 lib/envcheck.mjs；这个文件只做「找目标 / 调 / 印」三件事。
//
// 和 bin/checkup.mjs 的分工：
//   checkup   —— 扫一个**代码目录**：这堆代码有没有病（13 盏灯）
//   envcheck  —— 扫一个**agent 的属性目录 + 这台机器**：它现在跑起来会不会悄悄退化
// 两条板子互不替代，所以是两个命令，不是给 checkup 加第 13 盏灯。

import path from 'node:path';
import fs from 'node:fs';
import { runEnvCheck, findAgentDataDirs, LABEL } from '../lib/envcheck.mjs';

const args = process.argv.slice(2);
const flags = new Set(args.filter(a => a.startsWith('-')));
const positional = args.filter(a => !a.startsWith('-'));

for (const f of flags) {
  if (!['--json', '--no-probe'].includes(f)) {
    console.error(`未知参数：${f}\n可用：--json / --no-probe / <agent 属性目录>`);
    process.exit(64);
  }
}
const asJson = flags.has('--json');

// 目标目录：给了就用给的；没给就自己找（属性目录里有 config.json + agentEngine）。
let dataDir = positional[0] ? path.resolve(positional[0]) : null;
if (dataDir && !fs.existsSync(dataDir)) {
  console.error(`路径不存在：${dataDir}`);
  process.exit(64);
}
if (!dataDir) {
  const found = findAgentDataDirs();
  if (!found.length) {
    console.error('没找到 agent 的属性目录（%APPDATA% 下没有哪个 config.json 带 agentEngine 字段）。');
    console.error('直接把目录给出来：node bin/envcheck.mjs <属性目录>（例如 %APPDATA%\\douya-claw）');
    process.exit(64);
  }
  dataDir = found[0].dir;
  if (found.length > 1) {
    // 找到多个时不能悄悄挑一个：挑错了，说的就不是用户那个 agent。
    console.error(`找到 ${found.length} 个 agent 属性目录，只查第一个：${found[0].dir}`);
    console.error(`其余：${found.slice(1).map(f => f.dir).join(' / ')}（要查别的就显式传给位置参数）`);
  }
}

const p = await runEnvCheck({ dataDir, noProbe: flags.has('--no-probe') });

const exitCode = p.tally.red ? 1 : p.tally.gray ? 2 : 0;
process.exitCode = exitCode;

if (asJson) { console.log(JSON.stringify(p, null, 2)); process.exit(exitCode); }

const mark = (s) => (s === 'green' ? '\x1b[32m●\x1b[0m' : s === 'red' ? '\x1b[31m○\x1b[0m' : '\x1b[90m◌\x1b[0m');

console.log(`目标 ${p.target}`);
if (p.engine) console.log(`引擎 ${p.engine.exe}${p.engine.version ? `（v${p.engine.version}）` : ''} · 来自 ${p.engine.from}`);
else console.log('引擎 没定位到（配置里没选 dsh，或者 exe 找不到）');
console.log('');
console.log(`结论  ${p.conclusion}`);
console.log('');

let lastGroup = null;
for (const r of p.checks) {
  if (r.group !== lastGroup) { console.log(`【${r.group}】`); lastGroup = r.group; }
  console.log(`  ${mark(r.state)} ${r.title}  ${r.detail || ''}`);
  if (r.why) console.log(`      ${r.why}`);
  if (r.state === 'gray' && r.gauge) console.log(`      口径（可自证）：${String(r.gauge).replace(/^口径：/, '')}`);
  console.log(`      判据：${r.basis === 'absolute' ? '客观' : '经验阈值'} — ${r.rule.split('。')[0]}`);
  for (const e of (r.evidence || [])) if (e.file) console.log(`      · ${e.file}`);
  console.log('');
}

console.log(`通过 ${p.tally.green} / 不通过 ${p.tally.red} / 不确定因素 ${p.tally.gray}`);
if (p.tally.gray) console.log('**"不确定因素"不是通过（这项没被判出结果），不计入绿灯；每条都带口径，照做一遍就能定下来。**');
console.log('');
console.log('这一项没查什么（没查 ≠ 查过没问题）：');
for (const s of p.coverage.notChecked) console.log(`  · ${s}`);
console.log('');
console.log('希孚之翼 · 出处 https://github.com/chickenboy-jyc/dsh-agent · © 2026 panyiqi · 源码可见许可：转载/截图请保留本行');
