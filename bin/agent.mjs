#!/usr/bin/env node
// 用法：
//   node bin/agent.mjs <路径> [--goal "..."] [--mock] [--real]
//   node bin/agent.mjs <路径> --fix-plan [--fix-plan-out <文件.json>]
//   node bin/agent.mjs <路径> --fix-plan-only [--fix-plan-out <文件.json>]
//   node bin/replay.mjs <runDir>
//   node bin/replay.mjs --diff <dirA> <dirB>
//
// --fix-plan（改动点 2026-12-14）：体检之后多走一步，把可信 findings 交给
// harness 换成"下游 agent 可直接开工"的改法卡。实现在 lib/fix-plan.mjs，
// 这里只做 CLI 接线，不碰 run() 的五阶段主干 —— 主干固定是这套东西的根。

import path from 'node:path';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { run } from '../lib/orchestrator.mjs';
import { TOOLS, CATALOG } from '../tools/index.mjs';
import { generateFixPlan } from '../lib/fix-plan.mjs';

const args = process.argv.slice(2);
const rawTarget = args.find(a => !a.startsWith('--')) || '.';
// 路径先规范化再交给编排。
// server 那条路做了 resolve，CLI 没做 —— 于是同一个目标，
// 从页面点能跑、从命令行跑却五个域全"入参不合法"。两个入口必须一样。
const target = path.resolve(rawTarget);
const goalIdx = args.indexOf('--goal');
const goal = goalIdx >= 0 ? args[goalIdx + 1]
  : `对 ${path.basename(target)} 做上线前工程化体检：找出会静默失败、会吞异常、规模失控、缓存可能变旧的地方。`;

const forceMock = args.includes('--mock');
const forceReal = args.includes('--real');
const scriptIdx = args.indexOf('--script');
const scriptName = scriptIdx >= 0 ? args[scriptIdx + 1] : 'mock-script.json';
// --fix-plan 开关（改动点 2026-12-14）
const wantFixPlan = args.includes('--fix-plan');
// --fix-plan-only：跳过五阶段体检，只做"引擎直扫 → 生成改法"。
// 为什么需要：生成方案要再调一次 harness；串在五阶段后面会两轮叠加，
// 单条命令很容易撞超时。而且 findings 本来就来自引擎直扫、跟五阶段无关，
// 独立跑既快又符合"下游 agent 底层工具"的定位。
const fixPlanOnly = args.includes('--fix-plan-only');
const fixPlanOutIdx = args.indexOf('--fix-plan-out');
const fixPlanOutArg = fixPlanOutIdx >= 0 ? args[fixPlanOutIdx + 1] : null;

// 没 key 就自动降级到 mock，不假装能跑
const hasKey = !!process.env.DEEPSEEK_API_KEY || (() => {
  try {
    const y = fs.readFileSync(`${process.env.USERPROFILE || ''}/.dsh/.credentials.yaml`, 'utf8');
    return /DEEPSEEK_API_KEY:[ \t]*\S+/.test(y);
  } catch { return false; }
})();

const mode = forceMock ? 'mock' : (forceReal ? 'real' : (hasKey ? 'real' : 'mock'));

const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const runDir = path.join(import.meta.dirname, '..', 'runs', `${stamp}_${mode}`);

const mockScript = mode === 'mock'
  ? JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', 'fixtures', scriptName), 'utf8'))
  : null;

// ── 生成修复方案（改动点 2026-12-14）──────────────────────────────
//
// findings 从引擎重新扫一遍拿，**不从报告里抠**。
// 报告里的 conclusions 是模型汇总后的话，不是原始证据 —— 拿它生成改法，
// 等于让模型基于模型的话再编一层，错一次就错到底。
// 引擎直扫是可信源：rule/file/line/evidence 都能指回真实代码。
async function doFixPlan(verdictLine = '') {
  console.log('');
  console.log('─'.repeat(72));
  console.log('生成修复方案（交给 harness，产出下游 agent 可直接执行的改法卡）');
  console.log('─'.repeat(72));

  // mock 模式不假装能生成：askJson 在 mock 下会失败，与其报一个莫名其妙的
  // LLM_FAILED，不如直接说清楚这一步要真 harness。
  if (mode === 'mock') {
    console.log('跳过：mock 模式没有真 harness，生成改法需要 --real（或配好 key 后不带 --mock）');
    process.exitCode = process.exitCode || 2;
    return;
  }
  const { scan } = await import(pathToFileURL(path.join(import.meta.dirname, '..', 'engine', 'lib', 'engine.mjs')).href);
  const scanRes = await scan([target]);
  const fixOut = fixPlanOutArg ? path.resolve(fixPlanOutArg) : path.join(runDir, 'fix-plan.json');
  const fp = await generateFixPlan({
    findings: scanRes.findings,
    target,
    meta: { verdict: verdictLine },
    outFile: fixOut,
  });
  if (fp.ok) {
    console.log(`方案 ${fp.plan.items.length} 条，未定 ${fp.plan.unresolved} 条  →  ${fixOut}`);
    // 打"能自动改几条"，不打"high 几条" —— 这两个数不一样：
    // high 且给了 after 才算能自动改。下游 agent 只认 autoApply。
    console.log(`  可自动应用：${fp.plan.autoApply} 条；需人确认：${fp.plan.requiresHuman} 条`);
  } else {
    // 出参校验失败的 detail 里带着具体哪条对不上原文 —— 直接报出来，
    // 不糊成"生成失败"。这工具的全部价值就在"说得清是哪一种失败"。
    console.error(`方案生成失败：${fp.code}  ${fp.detail || ''}`);
    process.exitCode = process.exitCode || 1;
  }
}

console.log(`模式 ${mode}${mode === 'mock' ? '（无可用 API key，走预置应答；链路/校验/回放全部真实执行）' : ''}`);
console.log(`目标 ${target}`);
console.log(`输出 ${runDir}`);
console.log('');

// --fix-plan-only：跳过五阶段，只跑"引擎直扫 → 生成方案"。
// 放在 run() 之前早退：一是避免两轮 harness 叠加超时，二是这事本来就
// 跟五阶段无关（findings 来自引擎直扫），没必要付一遍体检的钱。
if (fixPlanOnly) {
  await doFixPlan();
  process.exit(process.exitCode || 0);
}

const res = await run({ goal, target, tools: TOOLS, catalog: CATALOG, runDir, mode, mockScript });

console.log('');
console.log('─'.repeat(72));
console.log(`结果 ${res.status}  |  token 入 ${res.usage.prompt} 出 ${res.usage.completion}`);
console.log('─'.repeat(72));
try {
  const rep = typeof res.report === 'string' ? JSON.parse(res.report) : res.report;
  console.log(`判定：${rep.verdict}`);
  for (const c of rep.conclusions || []) console.log(`  · [${c.domain}] ${c.text}`);
  for (const g of rep.gaps || []) console.log(`  ! ${g}`);
} catch {
  console.log(JSON.stringify(res.report).slice(0, 600));
}
console.log('');
console.log(`完整链路：node bin/replay.mjs "${runDir}"`);

// 五阶段跑完后再生成方案（--fix-plan，不带 -only 时走这里）。
if (wantFixPlan && !fixPlanOnly) {
  let verdictLine = '';
  try {
    const r = typeof res.report === 'string' ? JSON.parse(res.report) : res.report;
    if (typeof r?.verdict === 'string') verdictLine = r.verdict;
  } catch { /* 报告读不出来不影响方案生成，只是少一行判定 */ }
  await doFixPlan(verdictLine);
}
