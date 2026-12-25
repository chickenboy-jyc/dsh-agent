#!/usr/bin/env node
// shipcheck CLI —— 按条列 findings 的扫描器（灯板 CLI 是另一条：bin/checkup.mjs）。
//
// 用法：
//   node bin/shipcheck.mjs <文件或目录> [选项]
//
// 退出码：0 无阻断 / 1 有阻断（critical）/ 64 参数或配置错误（基线读不出来、版本不对）。
//
// 和 bin/checkup.mjs 的分工（都调 engine/lib/engine.mjs 同一份 scan，不是两套结论）：
//   · checkup.mjs  → 13 盏灯（绿/红/不确定因素），回答"先看哪"
//   · shipcheck.mjs → 逐条 findings + 基线只拦新增 + 退出码，回答"哪几行、能不能进 CI"
//   基线文件不能混用：两边读的都是 engine 的基线，但只有这条 CLI 负责写它。

import fs from 'node:fs';
import path from 'node:path';
import { scan, buildBaseline, VERSION } from '../engine/lib/engine.mjs';
// BASELINE_VERSION 从 report.mjs 取，不在这里写死一个 2 —— 写死就又多一套口径，
// 而改引擎时忘了改这里，恰好会表现成"所有基线都被拒"，且看不出是为什么。
import { renderText, renderJson, renderMarkdown, BASELINE_VERSION } from '../engine/lib/report.mjs';

function parseArgs(argv) {
  const o = { targets: [], json: false, quiet: false, max: 12, only: null, external: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') o.json = true;
    else if (a === '--quiet') o.quiet = true;
    else if (a === '--external') o.external = true;
    else if (a === '--out') o.out = argv[++i];
    else if (a === '--md') o.md = argv[++i];
    else if (a === '--baseline') o.baseline = argv[++i];
    else if (a === '--write-baseline') o.writeBaseline = argv[++i];
    else if (a === '--only') o.only = String(argv[++i]).split(',').map(s => s.trim()).filter(Boolean);
    else if (a === '--max') o.max = parseInt(argv[++i], 10) || 12;
    else if (a === '-h' || a === '--help') o.help = true;
    else if (!a.startsWith('-')) o.targets.push(a);
  }
  return o;
}

const HELP = `shipcheck ${VERSION} — 上线前工程化体检（确定性扫描，不调用任何模型）

  node bin/shipcheck.mjs <文件或目录> [选项]

  --json                输出 JSON（给 agent / CI 吃）
  --out <path>          把 JSON 写到文件
  --md <path>           额外输出一份 Markdown
  --baseline <path>     已知问题放行，只报新增
  --write-baseline <p>  生成基线文件
  --only <a,b>          只跑指定规则
  --max <n>             每个规则最多展开 n 条
  --quiet               只打结论
  --external            额外跑一遍外部检查器（oxlint）。**结果不计入结论、不影响退出码**
`;

// ── 外部检查器（--external）────────────────────────────────────────────
//
// 为什么是**可选开关**，而不是默认接进主判定链路：
//
// 这个仓库唯一的卖点是「同输入同输出」。外部检查器的版本、装没装、规则集
// 三样都随机器变 —— 一旦接进主链路，这把尺子就变成"看环境给你什么答案"，
// 而它存在的意义恰恰是量别人。所以这里的边界是硬的：
//
//   · 默认不开（不装任何东西、不联网，行为与之前逐字节相同）
//   · 开了也**只输出**：不并进 findings、不参与 verdict、不碰退出码
//   · ok:false 时说"没查成"，绝不说"没问题" —— 这两句的处置方向相反
//   · 不走基线（基线是给确定性规则用的；给外部结果做基线，等于把
//     "今天 oxlint 心情不同"写成"已知问题"）
//
// 一句话：它可以被看见，但不能被引用。
// 渲染放在独立模块里（engine/lib/external-report.mjs）：纯字符串拼装，能单独测文案。
// 不塞进 engine/lib/report.mjs —— 那是确定性输出层，而外部检查器随环境变，物理隔开比注释可靠。
import { renderExternalText, renderExternalQuiet } from '../engine/lib/external-report.mjs';

async function runExternalSection(target) {
  // 动态 import：没开 --external 的路径上，连这个模块都不加载。
  // 也顺手保证"零依赖默认路径"这件事不被 external.mjs 的 top-level 副作用破坏。
  let runExternal, externalIgnoreGlobs;
  try {
    ({ runExternal } = await import('../engine/lib/external.mjs'));
    ({ externalIgnoreGlobs } = await import('../engine/lib/engine.mjs'));
  } catch (e) {
    return { ok: false, reason: `适配层加载失败：${e.message}` };
  }
  try {
    // 忽略清单必须传。不传就会扫 node_modules，然后红在别人的代码上，
    // 而人只会去改自己的项目 —— 比"没查"更坏。
    return runExternal('oxlint', target, { ignoreGlobs: externalIgnoreGlobs() });
  } catch (e) {
    return { ok: false, reason: e.message };
  }
}


async function main() {
  const o = parseArgs(process.argv.slice(2));
  if (o.help || o.targets.length === 0) {
    console.log(HELP);
    process.exit(o.help ? 0 : 1);
  }

  // 读基线。读不出来必须报错退出，不能"当成没有基线继续跑" ——
  // 那样人会以为"只报了新增"，实际是全量，而且他是在看一份红得离谱的结果。
  let baseline = null;
  if (o.baseline) {
    try {
      baseline = JSON.parse(fs.readFileSync(o.baseline, 'utf8'));
    } catch (e) {
      console.error(`基线读不出来：${o.baseline}\n${e.message}\n`
        + '（如果基线文件还没生成，先用 --write-baseline 生成一份）');
      process.exit(64);
    }
  }

  // 基线版本必须在**这里**挡住，不能留到扫描层去抛。
  //
  // 实测（2026-12-11）：把检查放在 engine 的 applyBaseline 里，结果是
  //   · 退出码 2 —— 和"扫描本身起不来"同一个码，分不清是环境问题还是配置问题
  //   · 顶部写着"scan failed:"，像是扫描崩了，其实是基线格式换了
  //   · 重建指令写成了 bin/checkup.mjs —— 读基线的是这条 CLI，重建也得是它，
  //     而且 checkup 那边基线只用来"压掉已知问题不参与判灯"，不负责写基线文件；
  //     照着错的那条命令做，会再错一次
  // 一条配置错误被包装成"扫描失败"，正是这个工具在别人代码里专抓的病。
  if (baseline && baseline.version !== BASELINE_VERSION) {
    console.error(`基线版本不对：文件是 v${baseline.version ?? '?'}，当前工具用 v${BASELINE_VERSION}。`);
    console.error('两版指纹算法不同（v1 按文件名、v2 按相对路径）。混用会让所有条目都匹配不上，');
    console.error('表现成"整个项目全是新增" —— 那比报错更难查。');
    console.error('');
    console.error(`重建：node bin/shipcheck.mjs ${o.targets.join(' ')} --write-baseline ${o.baseline}`);
    process.exit(64);
  }

  const res = await scan(o.targets, { only: o.only, baseline });

  if (o.writeBaseline) {
    const bl = buildBaseline(res.all);
    fs.writeFileSync(o.writeBaseline, JSON.stringify(bl, null, 2));
    console.log(`基线已写入 ${o.writeBaseline}（${Object.keys(bl.entries).length} 个指纹 / ${res.all.length} 处）`);
  }

  for (const e of res.ruleErrors) console.error(`[规则执行失败] ${e.rule} @ ${e.file}: ${e.message}`);

  const meta = {
    file: res.files.length === 1 ? res.files[0] : `${res.files.length} 个文件`,
    version: VERSION,
    baseline: res.baselineInfo,
    max: o.max,
  };

  // 外部检查器：跑在**结论之后**。位置本身就是一条约束 ——
  // 放在 scan 之前，就会有人顺手把它的结果并进 findings；
  // 放在 exit 之前但读 res.summary，迟早有人让它改退出码。
  // 这里它拿不到 res，也碰不到 summary。
  const ext = o.external ? await runExternalSection(o.targets[0]) : null;

  const json = renderJson(res.findings, meta);
  if (o.json) {
    // 外部结果走**独立字段**，绝不并进 findings。
    // 并进 findings 就等于进了 summary、进了 verdict、进了退出码 —— 隔离白做。
    let payload = json;
    if (ext) {
      try {
        payload = JSON.stringify({ ...JSON.parse(json), external: ext }, null, 2);
      } catch {
        // 序列化失败也不能退回"丢掉 external 假装没跑" —— 那是最坏的一种静默。
        console.error('[外部检查器] 结果无法并入 JSON 输出');
      }
    }
    process.stdout.write(payload + '\n');
  } else if (o.quiet) {
    console.log(res.verdict.line);
    // --quiet 下也只多两行：跑了没有、多少条。不塞细节，但绝不隐瞒"没查成"。
    if (ext) console.log(renderExternalQuiet(ext));
  } else {
    console.log(renderText(res.findings, meta));
    if (ext) console.log(renderExternalText(ext));
  }

  if (o.out) fs.writeFileSync(o.out, json);
  if (o.md) fs.writeFileSync(o.md, renderMarkdown(res.findings, meta));

  // ★ 退出码只看确定性规则。--external 开了也一样 —— 这正是它能被信任的原因：
  //   一份"加不加外部检查器，退出码都相同"的结论，才可以进 CI。
  process.exit(res.summary.critical > 0 ? 1 : 0);
}

main().catch(e => { console.error('scan failed:', e.message); process.exit(2); });
