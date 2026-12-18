#!/usr/bin/env node
// shipcheck MCP 服务（stdio，换行分隔的 JSON-RPC 2.0）
//
// 为什么是这个形态，而不是"一个会自己探索的测试 agent"：
//   agent 能做的只有一件事 —— 调用 shipcheck_scan，然后读它返回的文字。
//   判定权永远在规则里，不在模型里。
//   如果让模型自己决定"这段代码有没有问题"，它给的答案和它评的那段代码一样不可复现。
//
// 挂法：把 bin/shipcheck-mcp.mjs 配成一个 stdio MCP server（command: node，args: [绝对路径]）。
// 和 bin/checkup.mjs 用的是同一份 engine/lib/engine.mjs —— 两条入口一个结论，不是两套实现。

import { scan, loadRules, VERSION } from '../engine/lib/engine.mjs';
import { renderText, summarize, verdict, BASELINE_VERSION } from '../engine/lib/report.mjs';
import fs from 'node:fs';
import readline from 'node:readline';

const TOOLS = [
  {
    name: 'shipcheck_scan',
    description: '对指定文件或目录做上线前工程化体检（类型误用 / 静默 catch / 异步失败被吞 / 巨型函数 / 无界缓存 / 无结果校验）。确定性扫描，同一份输入永远给同一份输出。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '要扫描的文件或目录（绝对路径）' },
        rules: {
          type: 'array', items: { type: 'string' },
          description: '只跑指定规则：type-misuse / silent-catch / silent-promise / runaway-function / unbounded-cache / no-guard',
        },
        baseline: { type: 'string', description: '基线文件路径。传了之后只报新增，已接受的旧问题不出现' },
        max: { type: 'number', description: '每个规则最多展开几条，默认 12' },
        format: { type: 'string', enum: ['text', 'json'], description: '默认 text' },
      },
      required: ['path'],
    },
  },
  {
    name: 'shipcheck_rules',
    description: '列出 shipcheck 当前能查的所有规则，以及每条规则能证明什么、不能证明什么。',
    inputSchema: { type: 'object', properties: {} },
  },
];

async function callTool(name, args = {}) {
  if (name === 'shipcheck_rules') {
    const rules = await loadRules(null);
    const lines = [`shipcheck ${VERSION} 规则表`, ''];
    for (const r of rules) {
      lines.push(`· ${r.id} — ${r.title}`);
      if (r.limits) lines.push(`  边界：${JSON.stringify(r.limits)}`);
    }
    lines.push('');
    lines.push('说明：这些规则只覆盖"静态能证"的问题。');
    lines.push('判定链走没走对、话术得不得体、检索召回够不够 —— 静态查不出来，只能靠埋点 + 回归集。');
    return lines.join('\n');
  }

  if (name !== 'shipcheck_scan') throw new Error(`未知工具：${name}`);
  if (!args.path) throw new Error('缺少参数 path');

  // 读基线的两个坑，对 agent 消费者比对人更致命 —— 人看到"scan failed"会去查，
  // agent 拿到一份全量结果会直接转述成"你这个项目有 254 个问题"，然后据此排优先级。
  //   1) 路径打错 / 文件还没生成：以前 `fs.existsSync` 挡住就当成"没有基线"继续跑，
  //      于是"只报新增"悄悄变成"报全量"，返回里 baseline 字段是 null，没人会去看。
  //   2) 版本不对：报文明明写着"所有条目都匹配不上"，表现也是一份全量结果。
  // 两处都改成抛错 —— MCP 的错误会被调用方读成"这次没查成"，而不是"查成了一堆红"。
  let baseline = null;
  if (args.baseline) {
    try {
      baseline = JSON.parse(fs.readFileSync(args.baseline, 'utf8'));
    } catch (e) {
      throw new Error(`基线读不出来：${args.baseline}（${e.message}）。`
        + '不能用"没有基线"顶上去 —— 那样返回的是全量结果，看起来像"只报了新增"。');
    }
    if (baseline.version !== BASELINE_VERSION) {
      throw new Error(`基线版本不对：文件是 v${baseline.version ?? '?'}，当前工具用 v${BASELINE_VERSION}。`
        + '两版指纹算法不同（v1 按文件名、v2 按相对路径），混用会让所有条目都匹配不上。'
        + `重建：node bin/shipcheck.mjs <目标目录> --write-baseline ${args.baseline}`);
    }
  }

  const res = await scan([args.path], { only: args.rules, baseline });
  const meta = {
    file: res.files.length === 1 ? res.files[0] : `${res.files.length} 个文件`,
    version: VERSION,
    baseline: res.baselineInfo,
    max: args.max || 12,
  };

  if (args.format === 'json') {
    return JSON.stringify({
      summary: res.summary,
      verdict: res.verdict,
      baseline: res.baselineInfo,
      ruleErrors: res.ruleErrors,
      findings: res.findings,
    }, null, 2);
  }
  return renderText(res.findings, meta);
}

// ---- 最小 JSON-RPC over stdio ----
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');

function ok(id, result) { send({ jsonrpc: '2.0', id, result }); }
function fail(id, code, message) { send({ jsonrpc: '2.0', id, error: { code, message } }); }

async function handle(msg) {
  const { id, method, params } = msg;
  // 通知没有 id，不回
  const isNotification = id === undefined || id === null;

  try {
    if (method === 'initialize') {
      return ok(id, {
        protocolVersion: params?.protocolVersion || '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'shipcheck', version: VERSION },
      });
    }
    if (method === 'notifications/initialized' || method === 'initialized') return;
    if (method === 'ping') return ok(id, {});
    if (method === 'tools/list') return ok(id, { tools: TOOLS });
    if (method === 'tools/call') {
      const name = params?.name;
      const args = params?.arguments || {};
      const text = await callTool(name, args);
      return ok(id, { content: [{ type: 'text', text }], isError: false });
    }
    if (isNotification) return;
    return fail(id, -32601, `未知方法：${method}`);
  } catch (e) {
    if (isNotification) return;
    return fail(id, -32603, e.message);
  }
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const t = line.trim();
  if (!t) return;
  let msg;
  try { msg = JSON.parse(t); } catch { return; }   // 非 JSON 行直接忽略，不要崩
  handle(msg);
});
