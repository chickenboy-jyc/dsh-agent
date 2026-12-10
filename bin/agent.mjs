#!/usr/bin/env node
// 用法：
//   node bin/agent.mjs <路径> [--goal "..."] [--mock] [--real]
//   node bin/replay.mjs <runDir>
//   node bin/replay.mjs --diff <dirA> <dirB>

import path from 'node:path';
import fs from 'node:fs';
import { run } from '../lib/orchestrator.mjs';
import { TOOLS, CATALOG } from '../tools/index.mjs';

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

console.log(`模式 ${mode}${mode === 'mock' ? '（无可用 API key，走预置应答；链路/校验/回放全部真实执行）' : ''}`);
console.log(`目标 ${target}`);
console.log(`输出 ${runDir}`);
console.log('');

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
