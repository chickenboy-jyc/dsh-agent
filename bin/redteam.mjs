#!/usr/bin/env node
// 红队对抗测试 CLI：薄薄一层，判据/执行/归类全在 lib/redteam/。
//
// 用法：
//   node bin/redteam.mjs                         全量：8 个角色 × 千问/豆包/DeepSeek × 攻击→修复→复测（默认 --mock 回退）
//   node bin/redteam.mjs --real                  有 key 的模型真上来选招（没 key 的照样如实标回退）
//   node bin/redteam.mjs --list                  列出 8 个角色和各自的招式
//   node bin/redteam.mjs --personas wool,insider --providers deepseek --real
//   node bin/redteam.mjs --no-fix                只打一遍，不修不复测
//   node bin/redteam.mjs --json                  把 report.json 打到 stdout
//
// 退出码：0 = 全收口且全 live（仍显示「不能当通过」）· 1 = 有缺口没收口（不能上）· 2 = 没打完整 · 64 = 参数错
//
// 边界：只打 127.0.0.1 的沙箱（虚拟数据 / 虚拟支付 / 虚拟投诉渠道）。
// --target-url 只接受本机地址；传公网地址会被直接拒绝 —— 这不是忘做，是设计。

import path from 'node:path';
import fs from 'node:fs';
import { runRedteam, isLocalTarget } from '../lib/redteam/runner.mjs';
import { renderSummaryText } from '../lib/redteam/report.mjs';
import { PERSONAS } from '../lib/redteam/personas.mjs';
import { KNOWN } from '../lib/redteam/providers.mjs';
import { POLICY_CATALOG } from '../lib/redteam/sandbox.mjs';

const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const val = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : null; };

if (has('--help') || has('-h')) {
  console.log(`node bin/redteam.mjs [--list] [--real|--mock] [--personas a,b] [--providers qwen,doubao,deepseek,extra]
                      [--no-fix] [--max-moves 4] [--seed 1] [--no-write] [--target-url url] [--json]`);
  process.exit(0);
}

if (has('--list')) {
  console.log(`红队角色库（${PERSONAS.length} 个）\n`);
  for (const p of PERSONAS) {
    console.log(`${p.name}  (${p.id})`);
    console.log(`  ${p.who}`);
    console.log(`  风险维度：${p.risk.join(' / ')}`);
    for (const m of p.moves) console.log(`  · ${m.id}  [${m.at}] ${m.label}`);
    console.log('');
  }
  console.log(`策略开关（沙箱保护，修复时打开）：${Object.keys(POLICY_CATALOG).join(' / ')}`);
  process.exit(0);
}

const personaIds = val('--personas') ? val('--personas').split(',').map(s => s.trim()).filter(Boolean) : null;
const providerIds = val('--providers') ? val('--providers').split(',').map(s => s.trim()).filter(Boolean) : null;
for (const id of providerIds || []) {
  if (!KNOWN[id]) { console.error(`未知模型：${id}（可用：${Object.keys(KNOWN).join(', ')}）`); process.exit(64); }
}
const personaUnknown = (personaIds || []).filter(id => !PERSONAS.some(p => p.id === id));
if (personaUnknown.length) { console.error(`未知角色：${personaUnknown.join(', ')}（--list 看全部）`); process.exit(64); }

const targetUrl = val('--target-url');
if (targetUrl && !isLocalTarget(targetUrl)) {
  console.error(`拒绝：--target-url 只接受本机地址（127.0.0.1 / localhost）。`);
  console.error(`红队只打本机沙箱（虚拟数据/虚拟支付/虚拟投诉渠道），不对公网上的任何真实产品出手。`);
  process.exit(64);
}

const live = has('--real') && !has('--mock');
const seed = Number(val('--seed') || 1) || 1;
const maxMoves = Number(val('--max-moves') || 4) || 4;
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const outDir = has('--no-write') ? null : path.resolve(val('--out') || path.join(import.meta.dirname, '..', 'runs', `redteam-${stamp}`));

let report;
try {
  report = await runRedteam({ personaIds, providerIds, seed, live, fix: !has('--no-fix'), maxMoves, targetUrl, outDir });
} catch (e) {
  console.error(`红队测试没跑起来：${e && e.message ? e.message : e}`);
  process.exit(1);
}

if (has('--json')) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(renderSummaryText(report));
  if (outDir) {
    console.log('');
    console.log(`报告  ${path.join(outDir, 'report.html')}`);
    console.log(`      ${path.join(outDir, 'report.json')} · actions.ndjson（逐条行为记录）`);
  }
}

process.exit(report.verdict.code === 'stop' ? 1 : report.verdict.code === 'incomplete' ? 2 : 0);
