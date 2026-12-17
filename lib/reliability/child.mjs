#!/usr/bin/env node
// 可靠性沙箱的「一个正在跑的服务」进程。
//
// runner 用 spawn 拉起它，它就是被测的那个服务：内存里有账本、有队列、有支付状态。
// 服务崩溃 = 这个进程真的退出（process.exit）—— 内存态跟着没了，只有写进临时目录的账本日志能救回来。
// 它不是「模拟崩溃」的开关状态：父进程要等到子进程真的退出（exit code），再用同一份账本日志把新进程拉起来。
//
// 配置从环境变量 REL_TARGET_CONFIG（一行 JSON）传进来：{ policies, seed, dataDir, faults, crashExitCode }
// 就绪后往 stdout 打一行 {"ready":true,"url":...}，父进程读到才开打。

import { startReliableTarget } from './target.mjs';

const cfg = JSON.parse(process.env.REL_TARGET_CONFIG || '{}');

const t = await startReliableTarget({
  policies: cfg.policies || {},
  seed: cfg.seed ?? 1,
  dataDir: cfg.dataDir || null,
  faults: cfg.faults || {},
  // 崩溃：先把响应写出去（res.end 回调里才会走到这），过 10ms 直接退出进程
  onCrash: () => setTimeout(() => process.exit(Number(cfg.crashExitCode) || 7), 10),
});

process.stdout.write(`${JSON.stringify({ ready: true, url: t.url, port: t.port })}\n`);

// 数据都是同步写盘的（appendFileSync），被父进程停掉时直接退出即可，不存在「还没落盘」的窗口
const quit = () => process.exit(0);
process.on('SIGTERM', quit);
process.on('SIGINT', quit);
