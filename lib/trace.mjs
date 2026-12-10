// 全链路 trace：每一步落一行 NDJSON，事后可回放、可归因。
//
// 为什么不用 console.log：日志是给人扫的，trace 是给程序读的。
// 没有结构化 trace，"错了不用猜"就只能靠回忆。

import fs from 'node:fs';
import path from 'node:path';

export const STEP_KINDS = {
  PLAN: 'plan',           // 规划：这一步打算干什么（模型产出）
  TOOL_ARGS: 'tool_args', // 工具入参（调用前）
  TOOL_RESULT: 'tool_result', // 工具返回（原始）
  GUARD_IN: 'guard_in',   // 入参校验判定
  GUARD_OUT: 'guard_out', // 出参可信度判定
  LLM: 'llm',             // 一次模型调用（含 token）
  DECIDE: 'decide',       // 分支决策（哪个域、哪条策略）
  FINAL: 'final',         // 汇总
  ERROR: 'error',
};

export class Trace {
  // onStep: 可选回调。CLI 不传（只落盘），服务端传（SSE 实时推给前端）。
  // 同一个事件既落盘又广播，保证"看到的"和"事后查的"完全是同一份，不会对不上。
  constructor(runDir, meta = {}, onStep = null) {
    this.runDir = runDir;
    fs.mkdirSync(runDir, { recursive: true });
    this.file = path.join(runDir, 'trace.ndjson');
    this.fd = fs.openSync(this.file, 'w');
    this.seq = 0;
    this.meta = meta;
    this.t0 = Date.now();
    this.usage = { prompt: 0, completion: 0, calls: 0 };
    this.onStep = onStep;
    this.closed = false;
    this.write({ kind: 'run_start', meta });
  }

  write(ev) {
    // 已经收尾了就不再写。
    // 没有这道闸，外层兜底在 final 之后再记一笔 error 就会 EBADF 抛出二次异常 ——
    // 结果是"处理崩溃的代码自己崩溃"，比原来的崩溃更难查。
    if (this.closed) return null;
    this.seq += 1;
    const rec = {
      seq: this.seq,
      ts: new Date().toISOString(),
      ms: Date.now() - this.t0,
      ...ev,
    };
    fs.writeSync(this.fd, JSON.stringify(rec) + '\n');
    if (this.onStep) {
      try { this.onStep(rec); } catch { /* 前端断了不能影响主流程 */ }
    }
    return rec;
  }

  plan(text, extra = {}) { return this.write({ kind: STEP_KINDS.PLAN, text, ...extra }); }

  toolArgs(tool, args) {
    return this.write({ kind: STEP_KINDS.TOOL_ARGS, tool, args });
  }

  toolResult(tool, ok, payload, extra = {}) {
    // payload 可能很大，trace 里只留摘要 + 前若干条，完整结果单独落文件
    return this.write({
      kind: STEP_KINDS.TOOL_RESULT, tool, ok,
      summary: summarize(payload),
      ...extra,
    });
  }

  guardIn(tool, verdict) {
    // verdict 必须嵌在子字段里，不能展开。
    // 展开过一次，verdict.kind（'ok' / 'reject'）就把事件自己的 kind（'guard_in'）覆盖掉了，
    // 结果两层校验在 trace 里彻底消失 —— 而回放时看不出来，因为事件还在，只是名字变了。
    // 这是"字段名撞车导致信息静默丢失"，和业务代码里那种 catch 吞掉异常是同一类错。
    return this.write({ kind: STEP_KINDS.GUARD_IN, tool, guard: verdict });
  }

  guardOut(tool, verdict) {
    return this.write({ kind: STEP_KINDS.GUARD_OUT, tool, guard: verdict });
  }

  llm({ model, promptTokens, completionTokens, durationMs, ok, error, purpose, detail }) {
    this.usage.prompt += promptTokens || 0;
    this.usage.completion += completionTokens || 0;
    this.usage.calls += 1;
    return this.write({
      kind: STEP_KINDS.LLM, model, purpose, ok,
      promptTokens, completionTokens, durationMs, error, detail,
      usageSoFar: { ...this.usage },
    });
  }

  decide(text, extra = {}) { return this.write({ kind: STEP_KINDS.DECIDE, text, ...extra }); }
  error(where, message, extra = {}) { return this.write({ kind: STEP_KINDS.ERROR, where, message, ...extra }); }

  final(text, extra = {}) {
    const rec = this.write({ kind: STEP_KINDS.FINAL, text, usage: { ...this.usage }, ...extra });
    try { fs.closeSync(this.fd); } catch { /* 重复关闭不算错 */ }
    this.closed = true;
    return rec;
  }
}

function summarize(payload) {
  if (payload == null) return { type: 'null' };
  if (Array.isArray(payload)) {
    return { type: 'array', length: payload.length, sample: payload.slice(0, 3) };
  }
  if (typeof payload === 'object') {
    const keys = Object.keys(payload);
    return { type: 'object', keys: keys.slice(0, 12), size: keys.length };
  }
  return { type: typeof payload, preview: String(payload).slice(0, 200) };
}
