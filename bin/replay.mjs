#!/usr/bin/env node
// 链路回放 CLI
//   node bin/replay.mjs <runDir>          回放一次运行
//   node bin/replay.mjs --diff <a> <b>    对比两次运行

import path from 'node:path';
import { renderReplay, diffRuns, analyze, readTrace } from '../lib/replay.mjs';

const args = process.argv.slice(2);

if (args[0] === '--diff') {
  const [, a, b] = args;
  if (!a || !b) { console.error('用法：node bin/replay.mjs --diff <dirA> <dirB>'); process.exit(1); }
  console.log(diffRuns(a, b));
  process.exit(0);
}

if (args[0] === '--latest') {
  const fs = await import('node:fs');
  const dir = path.join(import.meta.dirname, '..', 'runs');
  const list = fs.readdirSync(dir).filter(d => fs.existsSync(path.join(dir, d, 'trace.ndjson'))).sort();
  if (!list.length) { console.error('还没有任何运行记录'); process.exit(1); }
  console.log(renderReplay(path.join(dir, list[list.length - 1])));
  process.exit(0);
}

const dir = args[0];
if (!dir) { console.error('用法：node bin/replay.mjs <runDir> | --latest | --diff a b'); process.exit(1); }

// 有失败就退出码 1，方便 CI / 脚本判断
const causes = analyze(readTrace(dir));
console.log(renderReplay(dir));
process.exit(causes.length ? 1 : 0);
