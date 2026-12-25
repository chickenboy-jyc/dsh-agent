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
import { pathToFileURL } from 'node:url';
import { runCheckup, renderHtml, exitCodeOf, ICON, LABEL, groupSkipped } from '../lib/checkup.mjs';

// 基线版本号从 engine 取，不在这里写死一个 2 —— 写死就又多一套口径，
// 而改引擎时忘了改这里，恰好会表现成"所有基线都被拒"。
const { BASELINE_VERSION } = await import(
  pathToFileURL(path.join(import.meta.dirname, '..', 'engine', 'lib', 'report.mjs')).href);

const args = process.argv.slice(2);

// 参数解析自己写，是因为这里踩过一个坑：`--html` 后面跟输出路径，
// 而"目标目录"是靠"第一个不以 -- 开头的参数"猜的 —— 于是 `--html out/r.html target`
// 会把输出路径当成目标扫描，`--html` 不带值直接把 undefined 喂给 path.resolve 崩掉。
// 所以：认得出的旗标才收，认不出的直接报错（静默忽略未知参数 = 用户以为改了，其实没改）。
const VALUE_FLAGS = new Set(['--html', '--baseline', '--write-baseline']);
let htmlOut = null;
let baselinePath = null;
let writeBaselinePath = null;
const positional = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--json') continue;
  if (VALUE_FLAGS.has(a)) {
    const next = args[i + 1];
    const hasVal = next && !next.startsWith('--');
    if (a === '--baseline') {
      if (!hasVal) { console.error('--baseline 后面要跟基线文件路径'); process.exit(64); }
      baselinePath = path.resolve(next); i++;
      continue;
    }
    if (a === '--write-baseline') {
      if (!hasVal) { console.error('--write-baseline 后面要跟输出路径'); process.exit(64); }
      writeBaselinePath = path.resolve(next); i++;
      continue;
    }
    if (next && !next.startsWith('--') && /\.html?$/i.test(next)) {
      htmlOut = path.resolve(next);
      i++;
    } else {
      htmlOut = path.resolve('checkup-report.html');   // 不带值就用默认名
    }
    continue;
  }
  if (a.startsWith('--')) {
    console.error(`未知参数：${a}\n可用：--json / --html [输出.html] / --baseline <基线.json> / --write-baseline <输出.json> / <目标目录>`);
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

// 读基线。读不出来必须报错退出，不能"当成没有基线继续跑" ——
// 那样人会以为"只报了新增"，实际是全量，而且他是在看一份红得离谱的板子。
let baseline = null;
if (baselinePath) {
  try {
    baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
  } catch (e) {
    console.error(`基线读不出来：${baselinePath}\n${e.message}\n`
      + '（如果基线文件还没生成，先用 --write-baseline 生成一份）');
    process.exit(64);
  }
}

// 基线版本必须在**这里**挡住，不能留到扫描层去抛。
//
// 实测（2026-12-11）：把检查放在 engine 的 applyBaseline 里，结果是
//   · 退出码 2 —— 和"oxlint 起不来"同一个码，分不清是环境问题还是配置问题
//   · 同一句话在 5 盏灯下面各重复一遍（每盏灯都记一次"扫描没跑成"）
//   · 顶部写着"规模 0 个文件"，而文件好好躺在那儿 —— 人以为目录选错了
// 一条配置错误被包装成三句误导，正是这个工具在别人代码里专抓的病。
if (baseline && baseline.version !== BASELINE_VERSION) {
  console.error(`基线版本不对：文件是 v${baseline.version ?? '?'}，当前工具用 v${BASELINE_VERSION}。`);
  console.error('两版指纹算法不同（v1 按文件名、v2 按相对路径）。混用会让所有条目都匹配不上，');
  console.error('表现成"整个项目全是新增" —— 那比报错更难查。');
  console.error('');
  console.error(`重建：node bin/checkup.mjs ${target} --write-baseline ${baselinePath}`);
  process.exit(64);
}

const payload = await runCheckup(target, baseline ? { baseline } : {});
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
// 跳过的文件必须在"规模"下面一行就说出来。
//
// 实测（2026-12-24，AIkefu 的 ai-guide.js 2.5MB）：它被引擎按体积上限跳过，
// 屏幕上只剩"规模 0 个文件 / 0.0 千行"，而 12 盏灯全是"不确定因素"，
// 理由还写成"也许你给的是别的语言"。跳过这件事在引擎里一直有记录，
// 是这条 CLI 从来没读 —— 人只会以为目录选错了或工具不认这门语言。
// 没扫到 ≠ 没问题，所以这里把它印在规模旁边，不等读者翻到底。
if (payload.skipped && payload.skipped.length) {
  console.log(`跳过 ${payload.skipped.length} 个文件（没扫，不算进结论）：`);
  // 按原因归组（理由见 lib/checkup.mjs 的 groupSkipped）：
  // 本仓库自扫是 148 条，其中 145 条是"doc 里的静态 HTML 没有内嵌 script" ——
  // 平铺出来会把真正该看的"超上限"淹掉，而那一类才是"里面有问题却一条没看"。
  for (const g of groupSkipped(payload.skipped)) {
    const eg = g.files.length
      ? `（${g.files.join('、')}${g.count > g.files.length ? ` 等 ${g.count} 个` : ''}）` : '';
    console.log(`  · ${g.count} 个：${g.reason}${eg}`);
  }
  console.log('  完整清单看 --json 的 skipped 字段');
}
// 用了基线就必须在显眼处说出来。否则人看到"0 条"会当成"没有"，
// 而实际是"全被基线压掉了" —— 那是最容易骗过自己的一行输出。
if (payload.baseline) {
  console.log(`基线 压掉 ${payload.baseline.known} 条已知问题，本次只看新增（${payload.baseline.fresh} 条）`);
}
// 结论先行，而且这句话里必须带住"我只看了哪几类"。
// 实测（2026-12-13）：只给灯板计数时，"通过 12 / 不通过 0"被读成"没事"，
// 而同一份代码里有现成的 SQL 注入 —— 因为那句话没说"注入不在我的视野里"。
if (payload.conclusion) console.log(`\n结论  ${payload.conclusion}`);
console.log('');

// 生成基线要在渲染之后、早退之前做一次独立的 scan（不带 baseline），
// 否则 `--baseline x --write-baseline x` 这个组合会把"压剩的"写成新基线，
// 一轮下来已知问题会自己消失。
if (writeBaselinePath) {
  const engine = await import(pathToFileURL(path.join(import.meta.dirname, '..', 'engine', 'lib', 'engine.mjs')).href);
  const fresh = await engine.scan([target], {});
  fs.mkdirSync(path.dirname(writeBaselinePath), { recursive: true });
  fs.writeFileSync(writeBaselinePath, JSON.stringify(engine.buildBaseline(fresh.all), null, 2), 'utf8');
  if (!asJson) console.log(`基线已写出：${writeBaselinePath}（${fresh.all.length} 条）\n`);
}

let lastGroup = null;
for (const r of results) {
  if (r.group !== lastGroup) {
    console.log(`【${r.group}】`);
    lastGroup = r.group;
  }
  const mark = r.state === 'green' ? '\x1b[32m●\x1b[0m'
    : r.state === 'red' ? '\x1b[31m○\x1b[0m' : '\x1b[90m◌\x1b[0m';
  console.log(`  ${mark} ${r.title}  ${r.detail || ''}`);
  if (r.state === 'gray') {
    console.log(`      ${r.why}`);
    if (r.gauge) console.log(`      口径（可自证）：${String(r.gauge).replace(/^口径：/, '')}`);
  }
  console.log(`      判据：${r.basis === 'absolute' ? '客观' : '经验阈值'} — ${r.rule.split('。')[0]}`);
  for (const e of (r.evidence || [])) {
    const rel = e.file ? path.relative(target, e.file) || path.basename(e.file) : '?';
    console.log(`      · ${rel}:${e.line} ${String(e.message || '').slice(0, 60)}`);
  }
  console.log('');
}

console.log(`通过 ${tally.green} / 不通过 ${tally.red} / 不确定因素 ${tally.gray}`);
if (tally.gray) console.log('**"不确定因素"不是通过（这项没被判出结果），不计入绿灯；每条都带口径，照做一遍就能定下来。**');

// ── 能力边界：每次都必须印，不管扫到什么 ──────────────────────────────
//
// 不印这一段的后果有实测：s6-full（2 个文件、带 test/锁文件/CI）拿到
// "通过 12 / 不通过 0"，而 server.js 第一段就是 SQL 注入。
// 人看到 12 盏绿灯，会认为"这个项目没问题"；实际是"这 12 类没问题"。
// 这两句话差很多，而报告里原来一个字都没提。
if (payload.coverage) {
  console.log('');
  console.log('本工具不检查（这些没查，不是"查过没问题"）：');
  for (const s of payload.coverage.notChecked) console.log(`  · ${s}`);
  if (payload.coverage.hits && payload.coverage.hits.length) {
    console.log('');
    console.log('注意：扫描到注入形态（不产生红灯，静态证不了会不会被利用，请人工确认）：');
    for (const h of payload.coverage.hits) console.log(`  · ${h.kind}  ${h.file}`);
  }
}
console.log('');
console.log('希孚之翼 · 出处 https://github.com/chickenboy-jyc/dsh-agent · © 2026 panyiqi · 源码可见许可：转载/截图请保留本行');
