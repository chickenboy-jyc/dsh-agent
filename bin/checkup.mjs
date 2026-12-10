#!/usr/bin/env node
// 体检灯板 CLI：薄薄一层，判据全在 lib/checkup.mjs。
//
// 为什么 CLI 要变薄：同一套判据既要在终端跑，也要在页面上显示。
// 判据留在 CLI 里，页面就只能去解析终端输出 —— 而终端输出是给人看的
// （有颜色控制字符、有缩进、换个排版就变），解析一旦对不上，
// 页面会显示"没有灯"，看着像功能没做，实际是解析断了。
//
// 这个文件只做三件事：解析参数 / 调 runCheckup / 按格式输出。
// 判据一个字都不许写在这里。

import path from 'node:path';
import fs from 'node:fs';
import { runCheckup, renderHtml, exitCodeOf, ICON, LABEL } from '../lib/checkup.mjs';

const args = process.argv.slice(2);

// 参数解析自己写，是因为这里踩过一个坑：`--html` 后面跟输出路径，
// 而"目标目录"是靠"第一个不以 -- 开头的参数"猜的 —— 于是 `--html out/r.html target`
// 会把输出路径当成目标扫描，`--html` 不带值直接把 undefined 喂给 path.resolve 崩掉。
// 所以：认得出的旗标才收，认不出的直接报错（静默忽略未知参数 = 用户以为改了，其实没改）。
const VALUE_FLAGS = new Set(['--html']);
let htmlOut = null;
const positional = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--json') continue;
  if (VALUE_FLAGS.has(a)) {
    const next = args[i + 1];
    if (next && !next.startsWith('--') && /\.html?$/i.test(next)) {
      htmlOut = path.resolve(next);
      i++;
    } else {
      htmlOut = path.resolve('checkup-report.html');   // 不带值就用默认名
    }
    continue;
  }
  if (a.startsWith('--')) {
    console.error(`未知参数：${a}\n可用：--json / --html [输出.html] / <目标目录>`);
    process.exit(64);
  }
  positional.push(a);
}
const target = path.resolve(positional[0] || '.');
const asJson = args.includes('--json');

if (!fs.existsSync(target)) {
  console.error(`路径不存在：${target}`);
  process.exit(64);
}

const payload = await runCheckup(target);
const { tally, results } = payload;

if (payload.error && tally.green === 0 && tally.red === 0) {
  console.error(`扫描没跑成：${payload.error}`);
  // 但还是把整排灰输出出去 —— 空着退出会让人以为"没发现问题"。
}

// 灯板落盘要在 --json 早退之前做，否则 `--json --html` 就悄悄不写文件了。
if (htmlOut) {
  try {
    // 输出目录不存在就建。这一条是"从远端 clone 复验"时才暴露的：
    // 本地能跑，是因为 out/ 这个目录早就存在（而且被 gitignore 了），
    // clone 下来没有这个目录 —— 于是"在我机器上没问题"。
    fs.mkdirSync(path.dirname(htmlOut), { recursive: true });
    fs.writeFileSync(htmlOut, renderHtml(payload), 'utf8');
    if (!asJson) console.log(`灯板已写出：${htmlOut}`);
  } catch (e) {
    // 写不出去就必须吵。悄悄失败的话，人会以为灯板在那儿，实际什么都没有。
    console.error(`灯板写不出来：${htmlOut}\n${e.message}`);
    process.exit(74);
  }
}

// 退出码先无条件赋给 process.exitCode —— 只在 --json 分支里 exit 的话，
// 人在终端跑看到一片红、在 CI 里拿到 0，"退出码"就又成了假信号。
const exitCode = exitCodeOf(tally);
process.exitCode = exitCode;

if (asJson) {
  console.log(JSON.stringify(payload, null, 2));
  process.exit(exitCode);
}

// 终端渲染
console.log(`目标 ${payload.target}`);
console.log(`规模 ${payload.scale.files} 个文件 / ${(payload.scale.lines / 1000).toFixed(1)} 千行`);
console.log('');

let lastGroup = null;
for (const r of results) {
  if (r.group !== lastGroup) {
    console.log(`【${r.group}】`);
    lastGroup = r.group;
  }
  const mark = r.state === 'green' ? '\x1b[32m●\x1b[0m'
    : r.state === 'red' ? '\x1b[31m○\x1b[0m' : '\x1b[90m◌\x1b[0m';
  console.log(`  ${mark} ${r.title}  ${r.detail || ''}`);
  if (r.state === 'gray') console.log(`      ${r.why}`);
  console.log(`      判据：${r.basis === 'absolute' ? '客观' : '经验阈值'} — ${r.rule.split('。')[0]}`);
  for (const e of (r.evidence || [])) {
    const rel = e.file ? path.relative(target, e.file) || path.basename(e.file) : '?';
    console.log(`      · ${rel}:${e.line} ${String(e.message || '').slice(0, 60)}`);
  }
  console.log('');
}

console.log(`通过 ${tally.green} / 不通过 ${tally.red} / 没查成 ${tally.gray}`);
if (tally.gray) console.log('**"没查成"不是通过，它需要人去处理，不计入绿灯。**');
console.log('');
