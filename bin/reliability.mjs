#!/usr/bin/env node
// 可靠性测试 CLI（故障演练 · 独立测试：和代码体检、业务漏洞攻击分开跑）：薄薄一层，场景/开关/判据全在 lib/reliability/。
//
// 用法：
//   node bin/reliability.mjs                 全量：7 个故障场景 × （没保护 / 加上参考实现）+ 正常用户对照组
//   node bin/reliability.mjs --list          列出 7 个故障场景与 6 个可靠性开关（含业务规则代价）
//   node bin/reliability.mjs --no-fix        只跑基线（没有任何可靠性保护），不复测
//   node bin/reliability.mjs --json          把 report.json 打到 stdout
//   node bin/reliability.mjs --out <目录>     报告输出目录（默认 runs/reliability-<时间>）
//   node bin/reliability.mjs --open          跑完用 Chrome / Edge 打开报告
//   node bin/reliability.mjs --no-write      不落盘任何报告
//
// 退出码：0 = 全收口（仍显示「不能当通过」）· 1 = 加上参考实现后仍有场景没过（不能上）· 2 = 没跑完整 · 64 = 参数错
//
// 「参考实现」= 沙箱里写好的保护代码（6 个可靠性开关全开），不是你的项目被改了；要改你的代码是另一件事（① 的 --fix-plan 只出改法交接卡、不改文件）。
//
// 边界：只跑本机沙箱子进程（127.0.0.1 · 临时目录 · 虚拟数据 / 虚拟支付）。
// 故障注入是沙箱开关模拟的表现，不是真掐网线 / 真写满磁盘；没测的东西写在报告「诚实边界」里。

import path from 'node:path';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { runReliability } from '../lib/reliability/runner.mjs';
import { renderRelSummaryText } from '../lib/reliability/report.mjs';
import { SCENARIOS, RELIABILITY_POLICIES, RELIABILITY_POLICY_KEYS, SIM_MAX_INFLIGHT, scenarioCatalogText } from '../lib/reliability/chaos.mjs';

const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const val = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : null; };

if (has('--help') || has('-h')) {
  console.log(`node bin/reliability.mjs [--list] [--no-fix] [--seed 1] [--no-write] [--out <目录>] [--open] [--json]

故障演练（可靠性）· 独立测试：只测这一项，不含 ① 代码体检 与 ② 业务漏洞攻击（另外两份报告，分开跑）
7 个故障场景（含 1 个交叉地带：主动攻击 → 系统故障）；判据是「故障前后账本对得上」；只跑本机沙箱子进程（127.0.0.1 · 临时目录 · 虚拟数据）

--open：跑完用 Chrome / Edge 直接打开报告（绕过本机 .html 的文件关联 —— 双击打不开时用它，
        或用 REDTEAM_BROWSER 环境变量指定浏览器路径）`);
  process.exit(0);
}

// 同 bin/redteam.mjs：本机 .html 默认关联指着一个停用的 IE，双击打不开 → --open 直接找 Chrome / Edge
function openReport(file) {
  const win = process.platform === 'win32';
  const cands = [
    process.env.REDTEAM_BROWSER,
    win && 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    win && 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    win && 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    win && 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    !win && '/usr/bin/google-chrome', !win && '/usr/bin/chromium', !win && '/usr/bin/xdg-open',
  ].filter(Boolean);
  const exe = cands.find((p) => fs.existsSync(p));
  try {
    if (exe) {
      const c = spawn(exe, [file], { detached: true, stdio: 'ignore' });
      c.unref();
      return exe;
    }
    if (win) {
      const c = spawn('cmd', ['/c', 'start', '', file], { detached: true, stdio: 'ignore', windowsHide: true });
      c.unref();
      return '系统默认';
    }
    return null;
  } catch { return null; }
}

if (has('--list')) {
  console.log(`可靠性故障场景库（故障演练 · 独立测试 · ${SCENARIOS.length} 个故障场景 · 故障注入是沙箱开关模拟的表现）\n`);
  for (const s of SCENARIOS) {
    console.log(`· ${s.id}  [${s.at}]`);
    console.log(`    ${s.label}`);
    console.log(`    在问：${s.question}`);
    console.log(`    注入：${s.faultText}`);
    console.log(`    修法：${(s.fixes || []).join(' + ') || '—'}`);
  }
  console.log('');
  console.log(`可靠性开关（没保护全关 / 加上参考实现全开）${RELIABILITY_POLICY_KEYS.length} 个（参考实现 = 沙箱里写好的保护代码，不是你的项目被改了）：`);
  for (const k of RELIABILITY_POLICY_KEYS) {
    const p = RELIABILITY_POLICIES[k];
    console.log(`  · ${k}  ${p.name}`);
    console.log(`      ${p.why}`);
    if (p.concern) console.log(`      业务规则代价（待产品拍板）：${p.concern}`);
  }
  console.log('');
  console.log(`过载保护并发上限：${SIM_MAX_INFLIGHT}（loadShedding 打开时生效，超出的请求立即 503 OVERLOADED）`);
  console.log('');
  console.log(scenarioCatalogText());
  process.exit(0);
}

const seed = Number(val('--seed') || 1) || 1;
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const outDir = has('--no-write') ? null : path.resolve(val('--out') || path.join(import.meta.dirname, '..', 'runs', `reliability-${stamp}`));

let report;
try {
  report = await runReliability({ fix: !has('--no-fix'), seed, outDir });
} catch (e) {
  console.error(`可靠性测试没跑起来：${e && e.message ? e.message : e}`);
  process.exit(1);
}

if (has('--json')) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(renderRelSummaryText(report));
  if (outDir) {
    const htmlFile = path.join(outDir, 'report.html');
    const latestFile = path.join(path.dirname(outDir), 'reliability-latest.html');
    console.log('');
    console.log(`报告  ${htmlFile}`);
    console.log(`最新  ${latestFile}（固定名字，每次覆盖 —— 双击打不开时用 --open）`);
    console.log(`      ${path.join(outDir, 'report.json')} · actions.ndjson（逐条行为记录） · evidence/（账本日志与审计落盘）`);
    if (has('--open')) {
      const used = openReport(htmlFile);
      console.log(used ? `      已用浏览器打开：${used}` : '      没找到 Chrome / Edge，请手动打开上面的报告');
    }
  }
}

process.exit(report.verdict.code === 'stop' ? 1 : report.verdict.code === 'incomplete' ? 2 : 0);
