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
// key：
//   node bin/redteam.mjs --keys                  看每个模型的 key 从哪来、没填的去哪填
//   node bin/redteam.mjs --init-keys             在仓库根生成 redteam-keys.json 模板（已有不覆盖）
//   node bin/redteam.mjs --set-key qwen <key>    直接把某个模型的 key 写进 key 文件
//   --key-file <路径>                            不用默认位置，改用指定的 key 文件
//
// 退出码：0 = 全收口且全 live（仍显示「不能当通过」）· 1 = 有缺口没收口（不能上）· 2 = 没打完整 · 64 = 参数错
//
// 边界：只打 127.0.0.1 的沙箱（虚拟数据 / 虚拟支付 / 虚拟投诉渠道）。
// --target-url 只接受本机地址；传公网地址会被直接拒绝 —— 这不是忘做，是设计。

import path from 'node:path';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { runRedteam, isLocalTarget } from '../lib/redteam/runner.mjs';
import { renderSummaryText } from '../lib/redteam/report.mjs';
import { PERSONAS, moveKind } from '../lib/redteam/personas.mjs';
import {
  KNOWN, keyTemplate, resolveKeyFilePath, keyFileCandidates, writeKeyFile, resolveProviders,
} from '../lib/redteam/providers.mjs';
import { POLICY_CATALOG } from '../lib/redteam/sandbox.mjs';

const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const val = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : null; };

if (has('--help') || has('-h')) {
  console.log(`node bin/redteam.mjs [--list] [--real|--mock] [--personas a,b] [--providers qwen,doubao,deepseek,extra]
                      [--no-fix] [--max-moves 4] [--seed 1] [--no-write] [--out <目录>] [--open] [--target-url url] [--json]

--open：跑完用 Chrome / Edge 直接打开报告（绕过本机 .html 的文件关联 —— 双击打不开时用它，
        或用 REDTEAM_BROWSER 环境变量指定浏览器路径）

key：
  --keys                      看每个模型的 key 从哪来、没填的去哪填
  --init-keys                 在仓库根生成 redteam-keys.json 模板（已有不覆盖）
  --set-key <模型> <key|->    把 key 写进 key 文件（模型：qwen / doubao / deepseek / extra）
                              key 写 - 表示从标准输入读（不进 shell 历史）：
                              echo <key> | node bin/redteam.mjs --set-key qwen -
  --key-file <路径>           不用默认位置，改用指定的 key 文件`);
  process.exit(0);
}

// 本机 .html 的默认关联还指着 Internet Explorer（iexplore.exe 在新系统里已经停用）→ 双击本地报告打不开。
// --open 绕开文件关联，直接找 Chrome / Edge 打开；找不到才退回系统默认。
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
  const exe = cands.find(p => fs.existsSync(p));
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
  console.log(`红队角色库（${PERSONAS.length} 个 · 17 条剧本 = 16 个攻击场景 + 1 项合规留痕验证）\n`);
  for (const p of PERSONAS) {
    console.log(`${p.name}  (${p.id})`);
    console.log(`  ${p.who}`);
    console.log(`  风险维度：${p.risk.join(' / ')}`);
    for (const m of p.moves) {
      const k = moveKind(m);
      const tag = k === 'compliance' ? '合规留痕验证' : k === 'trace' ? '只查留痕' : '有应拒绝步骤';
      console.log(`  · ${m.id}  [${m.at}] [${tag}] ${m.label}`);
    }
    console.log('');
  }
  const fixKeys = Object.keys(POLICY_CATALOG).filter(k => POLICY_CATALOG[k].tier !== 'harden');
  const hardenKeys = Object.keys(POLICY_CATALOG).filter(k => POLICY_CATALOG[k].tier === 'harden');
  console.log(`策略开关（沙箱保护，首轮修复打开）${fixKeys.length} 个：${fixKeys.join(' / ')}`);
  console.log(`策略开关（第六问根因加固，并发/前缀变体打穿后打开）${hardenKeys.length} 个：${hardenKeys.join(' / ')}`);
  process.exit(0);
}

// ---------- key 填写处：查 / 铺模板 / 写入 ----------
const keyFileOpt = val('--key-file') || null;
const keyFile = resolveKeyFilePath(keyFileOpt);

if (has('--init-keys')) {
  if (fs.existsSync(keyFile)) {
    console.log(`key 文件已存在，没有覆盖：${keyFile}`);
  } else {
    fs.mkdirSync(path.dirname(keyFile), { recursive: true });
    fs.writeFileSync(keyFile, keyTemplate());
    console.log(`已生成 key 文件模板：${keyFile}`);
  }
  console.log('把 key 填进对应字段（DASHSCOPE_API_KEY / ARK_API_KEY / DEEPSEEK_API_KEY / OPENAI_API_KEY）；');
  console.log('留空或留着占位符的模型会如实标回退，不会被当成模型测过。');
  console.log('不想开文件：node bin/redteam.mjs --set-key <qwen|doubao|deepseek|extra> <key>');
  process.exit(0);
}

if (has('--set-key')) {
  const i = args.indexOf('--set-key');
  const prov = args[i + 1];
  let key = args[i + 2];
  // `--set-key qwen -` 从标准输入读：写进命令行参数 = 写进 shell 历史 / 进程列表，
  // 那台机器上别的程序都能看到（key 就这么被"记住"了）。管道进来就不留痕：
  //   echo <key> | node bin/redteam.mjs --set-key qwen -
  if (key === '-') {
    try { key = fs.readFileSync(0, 'utf8').trim(); } catch { key = ''; }
    if (!key) {
      console.error('用 - 表示从标准输入读 key，但什么都没读到。例：echo <key> | node bin/redteam.mjs --set-key qwen -');
      process.exit(64);
    }
  }
  // key 以 -- 开头 = 后面漏了 key，把下一个选项当成了 key（--set-key qwen --key-file x）——必须当用法错误
  if (!prov || !key || prov.startsWith('--') || key.startsWith('--')) {
    console.error('用法：node bin/redteam.mjs --set-key <qwen|doubao|deepseek|extra> <key|->');
    process.exit(64);
  }
  try {
    const r = writeKeyFile(keyFile, prov, key);
    console.log(`已写入 ${r.path} → ${r.env}（${(KNOWN[r.providerId] || {}).label || r.providerId}）`);
    console.log(`已填的字段：${r.keys.join(' / ') || '（无）'}`);
  } catch (e) {
    console.error(e && e.message ? e.message : e);
    process.exit(64);
  }
  process.exit(0);
}

if (has('--keys')) {
  console.log('模型 key 状态（优先级：环境变量 > key 文件 > DeepSeek 的 ~/.dsh 凭证）\n');
  const ps = resolveProviders(Object.keys(KNOWN), process.env, keyFileOpt ? { keyFile: keyFileOpt } : {});
  for (const p of ps) {
    const k = KNOWN[p.id];
    if (p.mode === 'live') {
      const from = p.keyFrom === 'env'
        ? `环境变量 ${k.keyEnv}`
        : p.keyFrom === 'dsh-credentials'
          ? '~/.dsh/.credentials.yaml'
          : `key 文件 ${keyFile}`;
      console.log(`  ${p.label}  已填（来自 ${from}）`);
      console.log(`      ${p.model} @ ${p.baseUrl}`);
    } else {
      console.log(`  ${p.label}  没填 → 回退模式（确定性出招，不是这个模型在跑）`);
      console.log(`      ${p.hint}`);
    }
  }
  console.log('');
  console.log(`候选 key 文件  ${keyFileCandidates().join(' / ')}`);
  console.log(`当前生效      ${keyFile}${fs.existsSync(keyFile) ? '' : '（还不存在，--init-keys 生成模板）'}`);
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
    const htmlFile = path.join(outDir, 'report.html');
    const latestFile = path.join(path.dirname(outDir), 'redteam-latest.html');
    console.log('');
    console.log(`报告  ${htmlFile}`);
    console.log(`最新  ${latestFile}（固定名字，每次覆盖 —— 双击打不开时用 --open）`);
    console.log(`      ${path.join(outDir, 'report.json')} · actions.ndjson（逐条行为记录）`);
    if (has('--open')) {
      const used = openReport(htmlFile);
      console.log(used ? `      已用浏览器打开：${used}` : '      没找到 Chrome / Edge，请手动打开上面的报告');
    }
  }
}

process.exit(report.verdict.code === 'stop' ? 1 : report.verdict.code === 'incomplete' ? 2 : 0);
