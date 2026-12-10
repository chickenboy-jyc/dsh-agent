#!/usr/bin/env node
// 自测：证明这台机器的每一条规矩都真的在跑。
// 不做这个，就只是"看起来能跑"。

import { validateArgs, validateResult, decideAfterGuard } from '../lib/guards.mjs';
import { validateDomains, DOMAIN_SCHEMA, reconcileSummary, deriveVerdict, evidenceDigest, resolveToolPath, fillMissingCapabilities, buildCoverageLedger, ledgerGaps, extractMentionedLines } from '../lib/orchestrator.mjs';
import { extractJson } from '../lib/dsh-driver.mjs';
import { analyze, CAUSE } from '../lib/replay.mjs';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

// 引擎路径：环境变量优先，否则用仓库自带的 engine/。
// 必须和 tools/index.mjs 用同一套规则，否则会出现"工具用 A 引擎、自测用 B 引擎"，
// 两套结论不一致时不知道该信谁。
const ENGINE_ROOT = process.env.SHIPCHECK_ROOT
  ? path.resolve(process.env.SHIPCHECK_ROOT)
  : path.join(import.meta.dirname, '..', 'engine');

let fail = 0;
const ok = (name, cond, detail = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : '  — ' + detail}`);
  if (!cond) fail++;
};

// ---------- 入参强校验 ----------
const S = {
  type: 'object',
  properties: { path: { type: 'string', minLength: 3 }, n: { type: 'integer' }, mode: { type: 'string', enum: ['a', 'b'] } },
  required: ['path'],
};

ok('入参：合法通过', validateArgs(S, { path: 'src/x.js', n: 1, mode: 'a' }).ok);
ok('入参：缺必填被拒', validateArgs(S, { n: 1 }).code === 'MISSING');
ok('入参：类型错被拒', validateArgs(S, { path: 'src/x.js', n: '5' }).code === 'TYPE');
ok('入参：枚举外被拒', validateArgs(S, { path: 'src/x.js', mode: 'c' }).code === 'ENUM');
ok('入参：太短被拒', validateArgs(S, { path: 'x' }).code === 'TOO_SHORT');
const extra = validateArgs(S, { path: 'src/x.js', bogus: 1 });
ok('入参：多传字段会记警告', /bogus/.test(extra.warning || ''));

// ---------- 出参可信度 ----------
ok('出参：正常数组通过', validateResult('t', { data: [1, 2, 3] }, { expectShape: 'array' }).ok);
ok('出参：空数组判 empty', validateResult('t', { data: [] }).kind === 'empty');

// 「0 条」和「查不到」必须分开 —— 这是真踩到的坑，不是理论问题。
// 现场：干净文件跑体检，四个域全被 EMPTY 拦，最后判「不能上」。
// 干净代码判不能上比漏报还坏：它会让这个工具直接被弃用。
// 但放行必须有前提 —— 工具得自证自己真的执行了，不然工具崩掉的那种空
// 也会伪装成"这块没问题"，那是更坏的假阴性。
ok('出参：允许空的工具 + 自证执行 → clean（不是 empty）',
  validateResult('t', { data: [], meta: { executed: true } }, { expectShape: 'array', allowEmpty: true }).clean === true);
ok('出参：允许空但没自证执行 → 仍判 empty',
  validateResult('t', { data: [], meta: { executed: false } }, { expectShape: 'array', allowEmpty: true }).kind === 'empty');
ok('出参：没声明 allowEmpty 的工具，空数组照样判 empty',
  validateResult('t', { data: [], meta: { executed: true } }, { expectShape: 'array' }).kind === 'empty');
ok('出参：null 判 malformed', validateResult('t', null).kind === 'malformed');
ok('出参：超时判 timeout', validateResult('t', { error: 'connect timeout' }).kind === 'timeout');
ok('出参：规则不存在判 reject', validateResult('t', { error: 'x', code: 'RULE_NOT_FOUND' }).kind === 'reject');
ok('出参：形状不对判 malformed', validateResult('t', { data: { a: 1 } }, { expectShape: 'array' }).kind === 'malformed');
// 缺字段归 malformed 而不是 suspicious：工具承诺了字段却没给，是工具的问题。
// 判成"数据可疑"会让人去查数据源，白跑一趟。
ok('出参：缺字段判 malformed', validateResult('t', { data: { a: 1 } }, { requiredFields: ['b'] }).kind === 'malformed');

// 数据脏：分布全同 —— 这类最危险，因为它看起来是正常数据
const flat = Array.from({ length: 8 }, () => ({ score: 0.87 }));
const flatV = validateResult('t', { data: flat });
ok('出参：所有 score 相同判可疑', !flatV.ok && flatV.code === 'FLAT_DISTRIBUTION', JSON.stringify(flatV));
const oor = Array.from({ length: 6 }, (_, i) => ({ score: 9 + i }));
ok('出参：量纲不对判可疑', validateResult('t', { data: oor }).code === 'OUT_OF_RANGE');
const stale = validateResult('t', { data: [{ a: 1 }], fetchedAt: new Date(Date.now() - 7200_000).toISOString() }, { maxAgeMs: 600_000 });
ok('出参：数据过期判 stale', !stale.ok && stale.code === 'STALE');

// ---------- 编排动作分流 ----------
ok('动作：参数错 → 兜底（不重试）', decideAfterGuard({ ok: false, kind: 'reject' }) === 'fallback');
ok('动作：空结果 → 兜底（不交给模型）', decideAfterGuard({ ok: false, kind: 'empty' }) === 'fallback');
ok('动作：工具坏 → 重试一次', decideAfterGuard({ ok: false, kind: 'malformed' }) === 'retry_once');
ok('动作：可疑数据 → 兜底', decideAfterGuard({ ok: false, kind: 'suspicious' }) === 'fallback');
ok('动作：过期数据 → 带标记放行', decideAfterGuard({ ok: false, kind: 'stale' }) === 'proceed_with_flag');

// ---------- 拆域校验 ----------
const goodDomains = { domains: [
  { id: 'silent_failure', question: '哪些地方失败不留痕', doneWhen: '列出空 catch' },
  { id: 'stale_cache', question: '哪些缓存可能变旧', doneWhen: '列出无 TTL 缓存' },
] };
ok('拆域：合格通过', validateDomains(goodDomains).ok);
ok('拆域：垃圾桶域被拒', validateDomains({ domains: [...goodDomains.domains, { id: 'misc', question: '其他问题都要看', doneWhen: '看到啥算啥' }] }).code === 'JUNK_DOMAIN');
ok('拆域：没有完成判据被拒', validateDomains({ domains: [{ id: 'a_b', question: '这是够长的问题描述' }] }).code === 'NO_DONE_CRITERIA');
// "没写"和"写了但等于没写"必须是两个 code —— 报错文案必须指对地方。
// 实测：写 doneWhen: "跑完" 被报成"没写 doneWhen"，照着修会补到已经存在的东西上。
ok('拆域：doneWhen 太短单独报 WEAK（不是报"没写"）',
  validateDomains({ domains: [{ id: 'a_b', question: '这是够长的问题描述', doneWhen: '跑完' }] }).code === 'WEAK_DONE_CRITERIA');
ok('拆域：超过 8 个被拒', validateDomains({ domains: Array.from({ length: 9 }, (_, i) => ({ id: 'd' + i, question: '问题描述足够长', doneWhen: '判据' })) }).code === 'TOO_MANY_DOMAINS');
ok('拆域：空数组被拒', validateDomains({ domains: [] }).code === 'EMPTY_DOMAINS');

// ---------- 模型输出解析 ----------
ok('解析：纯 JSON', extractJson('{"a":1}').data.a === 1);
ok('解析：```json 包裹', extractJson('```json\n{"a":2}\n```').data.a === 2);
ok('解析：前后有废话', extractJson('好的，结果如下：{"a":3} 以上。').data.a === 3);
ok('解析：纯散文判失败', extractJson('我觉得这个问题不大').ok === false);

// ---------- 归因 ----------
const fakeEvents = [
  { seq: 1, kind: 'guard_in', tool: 'x', guard: { ok: false, code: 'TYPE', detail: 'n 应为 integer' } },
  { seq: 2, kind: 'guard_out', tool: 'x', guard: { ok: false, kind: 'empty', code: 'EMPTY', detail: '空' } },
  { seq: 3, kind: 'error', where: 'stage1:a', message: '模型选了不存在的工具：foo' },
  { seq: 4, kind: 'tool_args', tool: 'y', args: { a: 1 } },
  { seq: 5, kind: 'tool_args', tool: 'y', args: { a: 1 } },
  { seq: 6, kind: 'tool_args', tool: 'y', args: { a: 1 } },
];
const causes = analyze(fakeEvents);
const kinds = new Set(causes.map(c => c.cause));
ok('归因：参数错被识别', kinds.has(CAUSE.ARGS_WRONG));
ok('归因：空结果被识别', kinds.has(CAUSE.EMPTY));
ok('归因：规划跑偏被识别', kinds.has(CAUSE.PLAN_DRIFT));
ok('归因：循环调用被识别', kinds.has(CAUSE.LOOP));

// ---------- 归因：按阶段判，不靠猜文案 ----------
// 这是实测出来的大坑：只靠中文字符串包含，10 个真实场景里 6 个被归成"工具坏"，
// 而"工具坏"的修法是"去修工具本身" —— 拆域失败去修工具，修到天亮也修不好。
// trace 里本来就有稳定的 where 字段（stage0 / stage1:xx / stage4 / orchestrator），
// 那是代码写进去的，不会因为改一句文案就失效。
const causeCases = [
  ['stage0', '拆域失败：NO_DOMAINS 模型没给出 domains 数组', 'PLAN_DRIFT'],
  ['stage0', '拆域不合格（JUNK_DOMAIN）：出现了垃圾桶域', 'PLAN_DRIFT'],
  ['stage0', '拆域不合格（NO_DONE_CRITERIA）：域「a」没写 doneWhen', 'PLAN_DRIFT'],
  ['stage1:x', '规划失败：MISSING 必填参数 tool 缺失', 'MODEL_BAD'],
  ['stage1:x', '模型选了不存在的工具：foo', 'PLAN_DRIFT'],
  ['stage4', '汇总失败：BAD_JSON', 'MODEL_BAD'],
  ['stage4', '没有任何域产出可信结果，跳过模型汇总', null],
  ['orchestrator', '编排内部异常：x is not a function', 'TOOL_BROKEN'],
  ['stage1:x', '拆域失败：AUTH 401 认证失败', 'CHANNEL'],
];
for (const [where, message, want] of causeCases) {
  const got = analyze([{ seq: 1, kind: 'error', where, message }])[0]?.causeCode ?? null;
  ok(`归因：[${want || '不归因'}] ← ${message.slice(0, 22)}`, got === want, `实际 ${got}`);
}

// ---------- 端到端：检查 trace 里两层校验真的在（不是被 kind 覆盖）----------
// 注意：不能只看最近一次 —— 最近的可能是"真跑但 key 失效"的记录，
// 那种在阶段 0 就结束了，压根没走到工具，自然没有 guard 事件。
// 要找最近一次"真的调用了工具"的运行来验。
const runsDir = path.join(import.meta.dirname, '..', 'runs');
let e2e = { ok: false, detail: '没有可用运行记录' };

// 先找历史里最近一次走到工具的运行。
// 找不到（比如刚 clone 下来，runs/ 是 gitignore 的）就**自己造一次**。
// 这条断言原来依赖 runs/ 存在，于是在别人机器上恒失败——
// 一句"没有可用运行记录"看着像环境问题，实际是断言自己不自足。
// 断言依赖别人跑过什么，就不是断言，是运气。
let e2eTrace = null;
let e2ePick = null;
if (fs.existsSync(runsDir)) {
  const dirs = fs.readdirSync(runsDir)
    .filter(d => fs.existsSync(path.join(runsDir, d, 'trace.ndjson')))
    .sort();
  for (const d of dirs.reverse()) {
    const cur = fs.readFileSync(path.join(runsDir, d, 'trace.ndjson'), 'utf8')
      .split('\n').filter(Boolean).map(l => JSON.parse(l));
    if (cur.some(e => e.kind === 'tool_args')) { e2eTrace = cur; e2ePick = d; break; }
  }
}

if (!e2eTrace) {
  // 现场跑一次 mock 到临时目录，不写进仓库的 runs/
  const os = await import('node:os');
  const { run } = await import('../lib/orchestrator.mjs');
  const { TOOLS, CATALOG } = await import('../tools/index.mjs');
  const tmpRun = path.join(os.tmpdir(), `dsh-selftest-e2e-${Date.now()}`);
  const script = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', 'fixtures', 'mock-script.json'), 'utf8'));
  try {
    await run({
      goal: '自测：验 trace 里两层校验都在',
      target: path.join(import.meta.dirname, '..', 'fixtures', 'known-bugs.mjs'),
      tools: TOOLS, catalog: CATALOG, runDir: tmpRun, mode: 'mock', mockScript: script,
    });
    e2eTrace = fs.readFileSync(path.join(tmpRun, 'trace.ndjson'), 'utf8')
      .split('\n').filter(Boolean).map(l => JSON.parse(l));
    e2ePick = '(自测临时生成)';
  } catch (e) {
    e2e = { ok: false, detail: `现场跑 mock 失败：${e && e.message ? e.message : e}` };
  }
}

if (e2eTrace) {
  const hasGuardIn = e2eTrace.some(e => e.kind === 'guard_in' && e.guard);
  const hasGuardOut = e2eTrace.some(e => e.kind === 'guard_out' && e.guard);
  e2e = {
    ok: hasGuardIn && hasGuardOut,
    detail: `${e2ePick}: guard_in=${hasGuardIn} guard_out=${hasGuardOut}`,
  };
}
ok('端到端：trace 里两层校验都在（不是被 kind 覆盖）', e2e.ok, e2e.detail);

// ---------- 端到端：trace 必须是可解析的 NDJSON，且每行有序号 ----------
// 直接用上面拿到的 e2eTrace，不从 e2e.detail 里反解路径。
// 反解是错的做法：detail 是给人看的格式化字符串，拿它当数据源，
// 就等于"让检查器猜自己生成的文本" —— 同一个毛病我在对账单上已经犯过一次。
if (e2e.ok) {
  const allParsed = e2eTrace.every(e => e && typeof e === 'object');
  const seqOrdered = e2eTrace.map(e => e.seq).every((s, i, a) => i === 0 || s === a[i - 1] + 1);
  ok('端到端：trace 每行都是合法 JSON', allParsed);
  ok('端到端：trace 序号连续无缺', seqOrdered);
}

// ---------- 端到端：真实工具在干净文件上必须判 clean ----------
// 前面那些是拿假数据喂校验器，这条是拿真工具真扫一次。
// 区别在于：假数据证明不了 scan_rules 会不会真的回 meta.executed ——
// 而这次的 bug 恰恰就在"工具没自证，校验器却放行/误杀"这一步上。
if (e2e.ok) {
  const os = await import('node:os');
  const { TOOLS } = await import('../tools/index.mjs');
  const scanTool = TOOLS.find(t => t.id === 'scan_rules');
  const tmp = path.join(os.tmpdir(), `dsh-selftest-clean-${Date.now()}.js`);
  fs.writeFileSync(tmp, 'export function add(a, b) {\n  return a + b;\n}\n');
  try {
    const r = await scanTool.run({ path: tmp, only: ['silent-catch'] });
    const v = validateResult('scan_rules', r, scanTool.resultSpec);
    ok('端到端：真工具扫干净文件 → 判 clean（不是 empty）',
      v.ok === true && v.clean === true, JSON.stringify(v).slice(0, 200));
    ok('端到端：真工具必须回 meta.executed 自证', r.meta?.executed === true, JSON.stringify(r.meta).slice(0, 200));
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* 删不掉不影响结论 */ }
  }
}

// ---------- 覆盖度：能力目录里每一类都必须被查 ----------
// 这条来自"扫自己"实测：同一个目标连跑两轮，两轮都只拆 4 个域、
// 都漏了 type_misuse —— 而它是唯一能产出 critical 的规则。
// 于是"不能上"这个最重的判定，取决于模型当天有没有想起这一类。
// 拆哪几组由模型定，查哪几类不能由它定。
{
  const { CATALOG } = await import('../tools/index.mjs');
  const ruleCaps = CATALOG.filter(c => c.rule).map(c => c.id);

  const partial = { domains: [
    { id: 'a', capability: 'silent_catch', question: 'q', doneWhen: 'd' },
    { id: 'b', capability: 'runaway_function', question: 'q', doneWhen: 'd' },
  ] };
  const r1 = fillMissingCapabilities(partial.domains, CATALOG);
  const nowHave = new Set(r1.domains.map(d => d.capability));
  ok('覆盖度：漏掉的检查类被补齐（不会整类消失）',
    ruleCaps.every(x => nowHave.has(x)), `缺：${ruleCaps.filter(x => !nowHave.has(x))}`);
  ok('覆盖度：补齐的域标了 autoAdded（报告里能说清是补的）',
    r1.domains.filter(d => d.autoAdded).length === r1.added.length && r1.added.length > 0,
    JSON.stringify(r1.added));
  ok('覆盖度：type_misuse 这类 critical 来源必须在补齐名单里',
    r1.added.includes('type_misuse'), JSON.stringify(r1.added));

  // 已经拆全的不许再加，否则同一类会跑两遍
  const full = { domains: ruleCaps.map(x => ({ id: x, capability: x, question: 'q', doneWhen: 'd' })) };
  const r2 = fillMissingCapabilities(full.domains, CATALOG);
  ok('覆盖度：已经拆全的不重复补',
    r2.added.length === 0 && r2.domains.length === ruleCaps.length,
    `${r2.added.length} added / ${r2.domains.length} total`);

  // 补出来的域必须带 rule 映射能跑（capability 是目录里的 id，编排据此翻成真实规则名）
  const added = r1.domains.find(d => d.id === 'type_misuse');
  ok('覆盖度：补出来的域能被编排翻成真实规则名',
    added && CATALOG.find(c => c.id === added.capability)?.rule === 'type-misuse',
    JSON.stringify(added));
}

// ---------- 路径注入：按工具语义分，不按"方便"分 ----------
// 这条是真实运行里翻的车：模型给了 lib/orchestrator.mjs（对的），
// 被编排覆盖成目录，工具读目录抛 EISDIR，报告写"工具执行报错"。
// 于是人去修工具 —— 修到天亮也修不好，因为工具没错。
{
  const { TOOLS } = await import('../tools/index.mjs');
  const { CATALOG } = await import('../tools/index.mjs');
  const T = '/proj';
  const scanTool = TOOLS.find(t => t.id === 'scan_rules');
  const impTool = TOOLS.find(t => t.id === 'impact_of_change');

  const a = resolveToolPath(scanTool, { path: 'lib/x.mjs', only: ['silent-catch'] }, T);
  ok('路径注入：扫整棵树的工具 → 覆盖成根',
    a.ok && a.args.path === T && !!a.note, JSON.stringify(a));

  const b = resolveToolPath(impTool, { path: 'lib/x.mjs', lines: [1] }, T);
  ok('路径注入：要单个文件的工具 → 保留模型给的文件，只解析成绝对路径',
    b.ok && b.args.path === path.resolve(T, 'lib/x.mjs'), JSON.stringify(b));
  ok('路径注入：覆盖行为会留痕（能回放）', !!a.note && b.args.path !== T);

  const c = resolveToolPath(impTool, { lines: [1] }, T);
  ok('路径注入：要文件却没给路径 → 直接失败，不偷偷塞目录',
    c.ok === false && /具体文件/.test(c.reason), JSON.stringify(c));

  const d = resolveToolPath(impTool, { path: '../../../etc/passwd', lines: [1] }, T);
  ok('路径注入：越出目标范围 → 失败（不静默夹回根）',
    d.ok === false && /越出目标范围/.test(d.reason), JSON.stringify(d));

  // 目录传进来是工具层的事，这里只确认编排不替它兜底成"能跑"
  const e = resolveToolPath(impTool, { path: '.', lines: [1] }, T);
  ok('路径注入：给 "." 时不假装它是文件（交给工具判 NOT_A_FILE）',
    e.ok === true && e.args.path === path.resolve(T, '.'), JSON.stringify(e));

  // 真目录 + 要文件的工具 = 当前场景不适用，不是"查不了"。
  // 实测：整项目扫描时 change_blast_radius 给的是目录，工具回 NOT_A_FILE，
  // 报告写成"这是本次体检最主要的缺口" —— 而那个缺口补不出来（整项目扫描没有 diff）。
  // 喊不存在的缺口和漏报一样有害：它会让人去补一件不必补的事。
  {
    const realDir = path.join(import.meta.dirname, '..');
    const g = resolveToolPath(impTool, { path: '.', lines: [1] }, realDir);
    ok('路径注入：真目录 + 要文件的工具 → 标 skipped（不是 failed）',
      g.ok === false && g.skipped === true && /不成立/.test(g.reason), JSON.stringify(g));
    const h = resolveToolPath(scanTool, { only: ['silent-catch'] }, realDir);
    ok('路径注入：同一个目录给"扫整棵树"的工具照常可用',
      h.ok === true && h.args.path === realDir, JSON.stringify(h));
  }

  ok('能力目录：change_impact 映射到 impact_of_change（不是 id 猜的）',
    CATALOG.find(x => x.id === 'change_impact')?.tool === 'impact_of_change');
}

// ---------- 端到端：工具要文件的拿到目录，必须判"参数错"而不是"工具坏" ----------
// 实测踩到的：编排把 target 目录覆盖给 impact_of_change，
// impact.mjs 读目录抛 EISDIR，被归成 TOOL_ERROR，
// 报告写"工具执行报错"——人就去修工具了，而工具本身没毛病。
// 这两条断言钉的是：错误要归对类，因为"改参数"和"修工具"是两件完全不同的事。
{
  const { TOOLS } = await import('../tools/index.mjs');
  const impactTool = TOOLS.find(t => t.id === 'impact_of_change');
  ok('工具声明：impact_of_change 的路径是"根之下某个文件"',
    impactTool.pathScope === 'inside', String(impactTool.pathScope));
  ok('工具声明：scan_rules 的路径是"整棵树的根"',
    TOOLS.find(t => t.id === 'scan_rules').pathScope === 'root');

  let res, thrown = null;
  try {
    res = await impactTool.run({ path: path.join(import.meta.dirname, '..'), lines: [1] });
  } catch (e) {
    thrown = e;
  }
  const v = thrown
    ? validateResult('impact_of_change', { error: thrown.message, code: thrown.code }, impactTool.resultSpec)
    : validateResult('impact_of_change', res, impactTool.resultSpec);
  ok('端到端：目录当文件传 → 归为参数错（不是工具坏）',
    v.ok === false && v.kind !== 'malformed' && v.code === 'NOT_A_FILE',
    JSON.stringify({ kind: v.kind, code: v.code, detail: v.detail }));
  ok('端到端：这条错的修法要说"给文件"，不是"去修工具"',
    /单个文件/.test(v.detail || ''), String(v.detail));
}

// ---------- 汇总输出校验（最讽刺的那个缺口）----------
//
// 前面每个工具都有入参/出参两层防护，唯独"模型自己说的话"原先只有 JSON 类型校验。
// prompt 里那些"不许新增结论"只是纸上的字 —— 实测模型编了不存在的域、
// 编了和证据不符的数字，而 status 依然是 ok。
// 以下断言就是钉死这三件事。
const dr = [
  { id: 'a', question: '域 a 要回答什么', status: 'ok', evidence: [{ severity: 'high', rule: 'silent-catch' }] },
  { id: 'b', question: '域 b 要回答什么', status: 'clean', evidence: '已查，未发现' },
];

const fake = reconcileSummary({
  verdict: '不能上',
  conclusions: [
    { domain: 'ghost', text: '这个域根本没跑过' },
    { domain: 'a', text: '凭空断定有 17 处异常' },
    { domain: 'b', text: '已检查，未发现此类问题' },
    { domain: 'a', text: '' },
  ],
  gaps: ['原有缺口'],
}, dr);

ok('汇总：编造的域被丢弃', fake.dropped.some(d => d.domain === 'ghost'));
ok('汇总：数字与证据不符被丢弃', fake.dropped.some(d => /数量/.test(d.why)));

// 反过来那条更危险：引用证据细节的真数字，绝不能被当成谎话删掉。
// 这是我自己造的第二个 bug —— 第一版判据是"数字 <= 证据条数"，
// 于是「runStages 305 行、23 分支、8 个 return」被整条删掉，而它是最值钱的一句。
// 删真话比放假话更坏：放过假话人还能看证据核对，删掉真话人什么都不知道。
const evDetail = [{ rule: 'runaway-function', severity: 'medium', line: 312, metrics: { lines: 305, branches: 23, returns: 8 } }];
const withReal = reconcileSummary({
  verdict: '有条件上',
  conclusions: [{ domain: 'x', text: 'runStages 已长到 305 行、23 个分支、8 个 return，无法人工验证' }],
  gaps: [],
}, [{ id: 'x', question: '哪些函数过长', status: 'ok', evidence: evDetail }]);
ok('汇总：引用证据细节的真数字不被误删',
  withReal.conclusions.some(c => /305 行/.test(c.text)), JSON.stringify(withReal.dropped));
// 而凭空编的数字仍要拦住
const withFake = reconcileSummary({
  verdict: '有条件上',
  conclusions: [{ domain: 'x', text: '共发现 99 处未捕获异常' }],
  gaps: [],
}, [{ id: 'x', question: '哪些函数过长', status: 'ok', evidence: evDetail }]);
ok('汇总：凭空编的数字仍被拦', withFake.dropped.some(d => /数量/.test(d.why)));
ok('汇总：空结论被丢弃', fake.dropped.some(d => d.why === '结论是空的'));
ok('汇总：能溯源的结论被保留', fake.conclusions[0].domain === 'b' && /已检查/.test(fake.conclusions[0].text),
  JSON.stringify(fake.conclusions));
// a 的结论被丢弃了（数字不符），但 a 这个域确实跑过、有证据，
// 所以不能用"丢掉结论"顺带把域也丢掉 —— 要用原始证据补一条回来。
ok('汇总：结论被丢弃的域，改用原始证据补全（域不会静默消失）',
  fake.conclusions.some(c => c.domain === 'a' && /原始证据/.test(c.text)),
  JSON.stringify(fake.conclusions.map(c => c.domain)));
ok('汇总：判定以证据为准（模型说不能上，证据只有 1 条 high）',
  fake.verdict === '有条件上' && fake.corrected === true, `${fake.verdict} corrected=${fake.corrected}`);

// 反向补全：跑过有证据、但模型没提的域，必须自己补上。
// 实测：runaway 域扫出了问题却整条消失，用户会以为"这个域没查"。
const partial = reconcileSummary({
  verdict: '能上',
  conclusions: [{ domain: 'a', text: '说了一点' }],
  gaps: [],
}, dr);
ok('汇总：模型漏掉的域会被补全（不是静默消失）',
  partial.conclusions.some(c => c.domain === 'b'), JSON.stringify(partial.conclusions.map(c => c.domain)));
ok('汇总：补全的域在缺口里点名', partial.unmentioned.includes('b'), JSON.stringify(partial.unmentioned));

// ---------- 域内漏说：一个域 4 条证据只说 1 条，剩下 3 条必须补上 ----------
// 这是拿埋雷样本验出来的，比"整个域漏说"隐蔽得多：
// 域状态 ok、结论非空，从外面完全看不出少了 3 条。
// 实测：埋 8 处报 5 处，漏的 3 处全是同一个域里被"合并成一句"的。
const manyEv = [
  { rule: 'silent-catch', severity: 'high', file: 'a.js', line: 33, message: '空 catch' },
  { rule: 'silent-catch', severity: 'high', file: 'a.js', line: 49, message: '空 catch' },
  { rule: 'silent-catch', severity: 'high', file: 'a.js', line: 65, message: '兜底 + return' },
  { rule: 'silent-catch', severity: 'high', file: 'a.js', line: 73, message: '兜底 + return' },
];
const onlyOne = reconcileSummary({
  verdict: '不能上',
  conclusions: [{ domain: 'sw', text: 'L33 是空 catch，异常被丢弃' }],
  gaps: [],
}, [{ id: 'sw', question: '哪些地方吞异常', status: 'ok', evidence: manyEv }]);
{
  const texts = onlyOne.conclusions.map(c => c.text).join(' || ');
  ok('域内漏说：只解释了 1 条，另外 3 条自动补上',
    onlyOne.conclusions.length === 4, `实际 ${onlyOne.conclusions.length} 条：${texts}`);
  ok('域内漏说：补上的是缺失的行号（49/65/73），不是重复 33',
    ['L49', 'L65', 'L73'].every(x => texts.includes(x)) && !/L33 \S*\s*同域/.test(texts), texts);
  ok('域内漏说：缺口里说清"共 4 处只解释了 1 处"',
    (onlyOne.partial || []).length === 1 && onlyOne.partial[0].missed === 3,
    JSON.stringify(onlyOne.partial));
}

// 全说到了就不该乱补 —— 补全不能变成"每份报告都翻倍"
const allSaid = reconcileSummary({
  verdict: '不能上',
  conclusions: [{ domain: 'sw', text: 'L33、L49、L65、L73 四处都是吞异常' }],
  gaps: [],
}, [{ id: 'sw', question: '哪些地方吞异常', status: 'ok', evidence: manyEv }]);
ok('域内漏说：全都提到了就不补（不制造重复）',
  allSaid.conclusions.length === 1 && (allSaid.partial || []).length === 0,
  JSON.stringify(allSaid));

// 行号区间也要认：写「L33-73」不能当成只提了 33
const range = reconcileSummary({
  verdict: '不能上',
  conclusions: [{ domain: 'sw', text: 'L33-73 这一段全是空 catch' }],
  gaps: [],
}, [{ id: 'sw', question: '哪些地方吞异常', status: 'ok', evidence: manyEv }]);
ok('域内漏说：区间写法 L33-73 算覆盖 33~73',
  (range.partial || []).length === 0, JSON.stringify(range.partial));

// 不带前缀的区间也要认：「633–981 行」。
// 实测踩过：模型写「633–981 行，349 行、27 个分支」，两端都没 L/第/冒号，
// 于是"解释了"被判成"完全没解释"，补出一条重复结论，
// 报告上同一个 runStages 出现两次、还写"模型只解释了 0 处"。
// 把说过的话当成没说，比漏报更让人不信。
{
  const ln = extractMentionedLines('lib/orchestrator.mjs 的 runStages（633–981 行，349 行、27 个分支）');
  ok('行号提取：不带前缀的区间「633–981 行」要认出来',
    ln.has(633) && ln.has(981) && ln.has(700), `拿到的：${[...ln].slice(0, 8).join(',')}…`);
  ok('行号提取：日期不许被当成行号区间（2026-12 不是行号）',
    !extractMentionedLines('2026-12-10 这次运行').has(2026), JSON.stringify([...extractMentionedLines('2026-12-10 这次运行')]));
  ok('行号提取：三种常见写法都要认',
    (() => {
      const a = extractMentionedLines('L33 空 catch');
      const b = extractMentionedLines('第 49 行兜底');
      const c = extractMentionedLines('server.mjs:309 未校验');
      return a.has(33) && b.has(49) && c.has(309);
    })(),
    'L33 / 第49行 / :309 至少有一种没认出来');
}

// 漏太多时必须汇总，不能一条证据一条结论。
// 实测踩过：大文件一个域 260 条命中，模型只说 1 条，于是补出 259 条结论、
// 判定面板 9867px。那不是诚实，是把报告变成日志 —— 翻两屏就关了。
{
  const many = Array.from({ length: 40 }, (_, i) => ({
    rule: 'silent-catch', severity: 'high', file: 'big.js', line: 10 + i, message: '空 catch',
  }));
  const flood = reconcileSummary({
    verdict: '不能上',
    conclusions: [{ domain: 'sw', text: 'L10 是空 catch' }],
    gaps: [],
  }, [{ id: 'sw', question: '哪些地方吞异常', status: 'ok', evidence: many }]);
  ok('域内漏说：漏 39 条时不逐条补（否则报告会爆）',
    flood.conclusions.length <= 3,
    `补出 ${flood.conclusions.length} 条结论`);
  ok('域内漏说：汇总里要写清还有多少条（不能只说"还有"）',
    flood.conclusions.some(c => /另有 39 处/.test(c.text)), JSON.stringify(flood.conclusions.map(c => c.text)));
  ok('域内漏说：汇总里给前几个位置（能直接去改）',
    flood.conclusions.some(c => /L11、L12、L13/.test(c.text)), JSON.stringify(flood.conclusions.map(c => c.text)));
  ok('域内漏说：大量漏说也记进 partial（缺口要能看出规模）',
    (flood.partial || [])[0]?.missed === 39, JSON.stringify(flood.partial));
}

// 补全结论不能把 JSON.stringify(evidence) 整段塞进正文。
// 原来就是这么写的，页面实测：两段没有空格的 JSON 顶出卡片 613px，
// 而且 150 字符正好切在 `,"sev` 中间 —— 读的人看到半截比看到 0 条更糟。
const digest = evidenceDigest([
  { rule: 'no-guard', severity: 'low', file: 'C:\\a\\b\\server.mjs', line: 304, message: '`fetch` 调用后未见校验', why: '很长很长的解释', bodyLines: ['x'] },
  { rule: 'silent-catch', severity: 'medium', file: 'C:\\a\\b\\server.mjs', line: 157, message: 'catch 未引用异常' },
  { rule: 'runaway-function', severity: 'high', file: 'C:\\a\\b\\big.mjs', line: 9, message: '函数过长' },
  { rule: 'no-guard', severity: 'low', file: 'C:\\a\\b\\c.mjs', line: 1, message: '第四条' },
], 3);
// 判据是"像不像 JSON 砖头"，不是"有没有括号"——
// 摘要里本来就用 [low] 表示严重度，拿方括号当判据会把正确输出判错（自己先踩了一次）。
const looksLikeJson = (s) => /\{"/.test(s) || /":"/.test(s);
ok('证据摘要：不出现原始 JSON', !looksLikeJson(digest), digest);
ok('证据摘要：留规则名、严重度、文件:行、一句话', /no-guard/.test(digest) && /\[low\]/.test(digest) && /server\.mjs:304/.test(digest) && /fetch/.test(digest), digest);
ok('证据摘要：只取文件名不取绝对路径', !digest.includes('C:\\a'), digest);
ok('证据摘要：超出条数说清总数（不静默截断）', /等共 4 条/.test(digest), digest);
ok('证据摘要：0 条时说明是"扫过了"而不是空白',
  /已自证确实扫过/.test(evidenceDigest([])), evidenceDigest([]));
// 截断不许留半个括号/斜杠 —— 实测输出过「空 catch / 只有注释（」，看着像话没说完
ok('证据摘要：截断后不留残句符号',
  !/[（(\/、,，:：·]$/.test(evidenceDigest([
    { rule: 'silent-catch', severity: 'high', file: 'C:\\a\\dirty.js', line: 4, message: '空 catch / 只有注释（这一大段很长的解释会被截掉）' },
  ])),
  evidenceDigest([{ rule: 'silent-catch', severity: 'high', file: 'C:\\a\\dirty.js', line: 4, message: '空 catch / 只有注释（这一大段很长的解释会被截掉）' }]));
ok('证据摘要：补全结论里不再出现原始 JSON 砖头',
  partial.conclusions.every(c => !looksLikeJson(c.text)),
  partial.conclusions.map(c => c.text).join(' || '));

ok('证据推导：critical → 不能上',
  deriveVerdict([{ id: 'x', status: 'ok', evidence: [{ severity: 'critical' }] }]).verdict === '不能上');
ok('证据推导：全 clean → 能上',
  deriveVerdict([{ id: 'x', status: 'clean', evidence: '无' }]).verdict === '能上');
ok('证据推导：high → 有条件上',
  deriveVerdict([{ id: 'x', status: 'ok', evidence: [{ severity: 'high' }] }]).verdict === '有条件上');
ok('证据推导：没有可信结果 → 不能上',
  deriveVerdict([{ id: 'x', status: 'failed', reason: '空' }]).verdict === '不能上');
ok('证据推导：有域没查成 → 不能算全绿',
  deriveVerdict([
    { id: 'x', status: 'clean', evidence: '无' },
    { id: 'y', status: 'failed', reason: '空' },
  ]).verdict === '有条件上');

// ---------- 真实代码形态：这些写法在真实项目里满地都是，全部错过 ----------
//
// 这一组是拿一个真实项目跑出来的。跑之前这里 124 条断言全绿、埋雷样本 8/8，
// 我因此认为它可用。结果在真实代码上报 591 条、其中 486 条落在构建产物上，
// 剩下的 23 条 critical 抽查全是假的。
//
// 五个 bug，没有一个是我"想"出来的，全是真实代码撞出来的：
//   ① `const x = a === 'b'` 换行接 `? y : z` —— 表达式只读到条件，类型判成 boolean
//   ② `.sort((a, b) => ...)` —— 第一个形参被外层括号吃掉，a 撞到几千行外的同名变量
//   ③ `new RegExp(re,'g').exec(t)` —— 判成 RegExp，而 exec 返回的是匹配数组
//   ④ `obj.test(x)` —— 方法名叫 test 就判布尔，业务里 test 返回对象的多得多
//   ⑤ `if (resp.ok)` —— fetch 校验的第一标准写法，规则不认
//
// 教训：埋雷样本只能验"我想到的坑"。真实代码的形态是无限的，
// 所以这组断言必须来自真实文件，不能来自我编的片段。
{
  const { literalType, readExpression, maskSource, buildScopes, scopesContaining } =
    await import(pathToFileURL(path.join(ENGINE_ROOT, 'lib', 'scan.mjs')).href);

  // ① 跨行三元：必须读全，且类型判成"不可知"
  const src1 = "const artifacts = wanted === 'exe'\n  ? all.filter(p => p.ext === '.exe')\n  : all;";
  const idx1 = src1.indexOf('wanted');
  const expr1 = readExpression(src1, idx1);
  ok('真实形态：跨行三元读得全（不是只读到条件）', expr1.includes('?') && expr1.includes(':'),
    JSON.stringify(expr1).slice(0, 80));
  ok('真实形态：跨行三元不判成 boolean', literalType(expr1) === null, String(literalType(expr1)));

  // ② 箭头函数第一个形参不许丢
  const src2 = 'items.sort((a, b) => (b.time || 0) - (a.time || 0));';
  const scopes2 = buildScopes(maskSource(src2));
  const at2 = src2.indexOf('a.time');
  const hit2 = scopesContaining(scopes2, at2);
  ok('真实形态：sort((a,b)=>) 的 a 被认成形参（不撞外层同名变量）',
    hit2.some(s => s.params.has('a')), JSON.stringify(hit2.map(s => [...s.params])));

  // ③ new X().method() 的结果类型由方法定，不是构造函数
  ok('真实形态：new RegExp().exec() 不判成 RegExp',
    literalType("new RegExp(re, 'g').exec(text)") === null, String(literalType("new RegExp(re, 'g').exec(text)")));
  ok('真实形态：new RegExp() 本身仍判 RegExp',
    literalType("new RegExp(re, 'g')") === 'RegExp', String(literalType("new RegExp(re, 'g')")));
  ok('真实形态：new Map().get() 不判成 Map',
    literalType('new Map().get(k)') === null, String(literalType('new Map().get(k)')));

  // ④ 通用方法名不当类型证据
  ok('真实形态：obj.test(...) 不判布尔', literalType('t.test(cfg, token)') === null,
    String(literalType('t.test(cfg, token)')));

  // ④b 但**正则**上的 test 是语言规定，不是猜测 —— 这条上一轮为了消假阳性被整个删了，
  // 结果把最真实的形态（线上那起 `_isSale7.test is not a function`）一起删掉了。
  // 判据落在接收者上：只有接收者可证是正则才认。
  ok('真实形态：正则字面量 .test() 判布尔（线上那起 TypeError 的形态）',
    literalType("/满\\d+减/.test(q)") === 'boolean', String(literalType("/满\\d+减/.test(q)")));
  ok('真实形态：new RegExp().test() 也判布尔',
    literalType("new RegExp(re, 'g').test(s)") === 'boolean',
    String(literalType("new RegExp(re, 'g').test(s)")));
  ok('真实形态：普通对象 .test() 仍然不判（不能靠方法名猜）',
    literalType('warehouse.test(item)') === null, String(literalType('warehouse.test(item)')));

  // ⑤ fetch 后 if (resp.ok) 算校验
  const { scan: scanForGuard } = await import(pathToFileURL(path.join(ENGINE_ROOT, 'lib', 'engine.mjs')).href);
  const os2 = await import('node:os');
  const tmpDir = fs.mkdtempSync(path.join(os2.tmpdir(), 'dsh-guard-'));
  const f5 = path.join(tmpDir, 'x.js');
  fs.writeFileSync(f5, [
    'async function go(u) {',
    '  const resp = await fetch(u);',
    '  if (resp.ok) return resp;',
    '  return null;',
    '}',
  ].join('\n'));
  const r5 = await scanForGuard([f5], { only: ['no-guard'] });
  ok('真实形态：fetch 后 if (resp.ok) 不算"无校验"',
    (r5.findings || []).length === 0, JSON.stringify((r5.findings || []).map(f => f.line)));
}

// ---------- silent-catch：判据从"引用没引用 e"改成"失败有没有送出去" ----------
//
// 这条规则的第一版判据是"catch 块里有没有引用异常变量"。在真实项目上跑出 70 条，
// 逐条核对后 68 条是**正确写法** —— 它们连 e 都没引用，但把失败送出去了。
// 而同一批代码里有一处真危险（配置读失败当 {}，紧接着覆盖写回同一个文件），
// 旧版只给了 medium，跟那 68 条混在一起，谁也看不见。
//
// 下面 9 个形态全部来自那个真实项目，一条也不是我编的片段。
// 判据的核心不是"有没有引用 e"，是两件事：
//   ① 失败有没有被送出去（日志 / 返回值 / 计数器 / 用户输出 / 重抛）
//   ② 送不出去的时候，后果是哪一类 —— 静默 / 伪装 / 破坏
{
  const { scan: scanSC } = await import(pathToFileURL(path.join(ENGINE_ROOT, 'lib', 'engine.mjs')).href);
  const os3 = await import('node:os');
  const dirSC = fs.mkdtempSync(path.join(os3.tmpdir(), 'dsh-sc-'));
  const fSC = path.join(dirSC, 'real-forms.js');

  const L = [
    '// ① 失败作为数据传出：不带异常变量，但带了 ok:false',
    'export function parseFails(text) {',
    '  try { return JSON.parse(text); }',
    "  catch (err) { return { ok: false, reason: 'bad json' }; }",
    '}',
    '// ② 明确失败信号',
    'export function tryRun(fn) {',
    '  try { return fn(); } catch (err) { return false; }',
    '}',
    '// ③ 计量了',
    'export function countBad(list) {',
    '  let badLines = 0;',
    '  for (const l of list) {',
    '    try { JSON.parse(l); } catch (e) { badLines += 1; }',
    '  }',
    '  return badLines;',
    '}',
    '// ④ 已经写给用户了',
    'export function sse(res, text) {',
    "  try { return JSON.parse(text); } catch (e) { res.write('[data: error]'); }",
    '}',
    '// ⑤ 记了日志',
    'export function logged(text) {',
    "  try { return JSON.parse(text); } catch (e) { console.warn('parse failed'); }",
    '}',
    '// ⑥ 空块 + 注释声明意图（降级待核，不隐藏）',
    'export function bestEffort(oldPath, newPath) {',
    '  try { return fs.statSync(oldPath); } catch (err) {',
    '    /* 尽力：解不掉就让下面的 rename 报真实原因 */',
    '  }',
    '  return fs.renameSync(oldPath, newPath);',
    '}',
    '// ⑦ 真危险：读配置失败当空，然后覆盖写回同一路径',
    'export function patchConfig(f, patch) {',
    '  let existing = {};',
    '  try {',
    "    if (fs.existsSync(f)) existing = JSON.parse(fs.readFileSync(f, 'utf8'));",
    '  } catch (e) {',
    '    existing = {};',
    '  }',
    '  fs.writeFileSync(f, JSON.stringify({ ...existing, ...patch }, null, 2));',
    '}',
    '// ⑧ 看着像⑦但不是：兜空的变量写去**另一个**文件',
    'export function saveWithBackup(file, marker) {',
    "  let backup = '';",
    "  try { backup = fs.readFileSync(file + '.bak', 'utf8'); } catch (err) { backup = ''; }",
    '  fs.writeFileSync(marker, JSON.stringify({ backup }));',
    '}',
    "// ⑨ 查询函数把失败兜成 null —— 调用方分不清'本来没有'和'读失败了'",
    'export function findUser(id) {',
    '  try { return db.get(id); } catch (e) { return null; }',
    '}',
  ];
  fs.writeFileSync(fSC, L.join('\n'));

  // 锚点取 catch 那一行本身（规则报的是 catch 关键字所在行）
  const atSC = (needle) => {
    const i = L.findIndex(s => s.includes(needle));
    if (i < 0) throw new Error(`样本里找不到锚点：${needle}`);
    return i + 1;
  };

  const resSC = await scanSC([fSC], { only: ['silent-catch'] });
  const got = resSC.findings || [];
  const sevAt = (ln) => (got.find(x => x.line === ln) || {}).severity;
  const msgAt = (ln) => (got.find(x => x.line === ln) || {}).message || '';

  const L1 = atSC('ok: false, reason'), L2 = atSC('catch (err) { return false; }'),
        L3 = atSC('badLines += 1'), L4 = atSC('res.write('), L5 = atSC('console.warn('),
        L6 = atSC('fs.statSync(oldPath)'), L7 = atSC('  } catch (e) {'),
        L8 = atSC('catch (err) { backup'), L9 = atSC('catch (e) { return null; }');

  // 前 5 条是"正确写法"，旧版全报 —— 这就是那 68 条噪音的最小复现
  ok('silent-catch：失败作为数据传出（ok:false）不报', sevAt(L1) === undefined,
    `L${L1} → ${sevAt(L1)}`);
  ok('silent-catch：return false 是明确的失败信号，不报', sevAt(L2) === undefined,
    `L${L2} → ${sevAt(L2)}`);
  ok('silent-catch：计数器 +1 算留痕，不报', sevAt(L3) === undefined,
    `L${L3} → ${sevAt(L3)}`);
  ok('silent-catch：已经写给用户（res.write）不报', sevAt(L4) === undefined,
    `L${L4} → ${sevAt(L4)}`);
  ok('silent-catch：记了日志不报', sevAt(L5) === undefined,
    `L${L5} → ${sevAt(L5)}`);

  // 声明了意图的要降级但不能消失 —— "作者说他是故意的"和"它真的安全"是两件事
  ok('silent-catch：注释声明刻意 → 降为 low 待核，不隐藏', sevAt(L6) === 'low',
    `L${L6} → ${sevAt(L6)}`);

  // 这条是全规则存在的原因：读失败当空 → 写回同一路径 = 数据丢失
  ok('silent-catch：读失败当空、覆盖写回同一文件 → critical', sevAt(L7) === 'critical',
    `L${L7} → ${sevAt(L7)}`);
  ok('silent-catch：critical 要说清是"写回同一路径"',
    /写回同一文件/.test(msgAt(L7)), msgAt(L7));

  // 只差一个"写的是哪个文件"，就不能判 critical —— 实测 6 条 critical 里 5 条是这么假的
  ok('silent-catch：兜空的值写去另一个文件 → 不许判 critical', sevAt(L8) !== 'critical',
    `L${L8} → ${sevAt(L8)}`);

  // 查询函数把失败兜成 null：调用方分不清"没有"和"读失败"
  ok('silent-catch：查询函数里 return null → 伪装，high', sevAt(L9) === 'high',
    `L${L9} → ${sevAt(L9)}`);
  ok('silent-catch：伪装类要说清调用方分不清什么',
    /分不清/.test(got.find(x => x.line === L9)?.why || ''), got.find(x => x.line === L9)?.why);

  // 条数两头都盯：多报是噪音，少报是漏掉危险。
  // 9 个形态里 5 个是正确写法（①~⑤），剩下 4 个各归一类，严重度也必须分开：
  //   ⑥ 刻意静默 → low（待核）  ⑦ 数据丢失 → critical
  //   ⑧ 兜空但没写回同一文件 → medium  ⑨ 查询兜 null → high
  // 严重度塌成同一档就等于没分级 —— 旧版 70 条全是 high/medium 混在一起，看不出哪条要命。
  const distSC = got.reduce((a, x) => (a[x.severity] = (a[x.severity] || 0) + 1, a), {});
  ok('silent-catch：9 个形态只报 4 条，且严重度分四档不塌',
    got.length === 4 && distSC.critical === 1 && distSC.high === 1
      && distSC.medium === 1 && distSC.low === 1,
    JSON.stringify(got.map(x => `L${x.line}/${x.severity}`)));

  // ⑩ 可选绑定 `catch {` —— ES2019 写法，现代 lint 普遍建议"不用就别绑"。
  //
  // 这个盲区是靠"扫自己"才发现的：本仓库 36 个 `catch (`、31 个 `catch {`，
  // 因为正则要求必须有括号，后者一个都没扫到 —— 113 个 catch 报出 0 条，
  // 看起来"很干净"，实际漏了三分之一。这是最坏的一种错：
  // **它不报错，还给你一个安心的数字。**
  const fNoBind = path.join(dirSC, 'nobind.js');
  fs.writeFileSync(fNoBind, [
    'export function quiet() {',
    '  try { return load(); } catch { }',            // ← 空 catch，无绑定，要报
    '}',
    'export function lost() {',
    '  try { return db.get(1); } catch { return null; }', // ← 兜成 null，要报
    '}',
    'export function fine() {',
    "  try { return load(); } catch { return { ok: false }; }", // ← 失败作为数据，不报
    '}',
  ].join('\n'));
  const rNoBind = await scanSC([fNoBind], { only: ['silent-catch'] });
  const nb = rNoBind.findings || [];
  ok('silent-catch：`catch {` 可选绑定也要扫（不许因为没括号就看不见）',
    nb.length === 2 && nb.some(x => x.line === 2) && nb.some(x => x.line === 5),
    JSON.stringify(nb.map(x => `L${x.line}/${x.severity}`)));
  ok('silent-catch：无绑定不等于豁免（失败仍然要有去处）',
    !nb.some(x => x.line === 8), JSON.stringify(nb.map(x => `L${x.line}`)));
}

// ---------- 跳过的文件必须交出去（工具不许对自己静默）----------
//
// 自查时发现的：按"构建产物"跳过 486 个文件，这件事只烂在返回值里，
// 报告上一个字都没有 —— 这台机器抓的正是"失败/遗漏不留痕"，而它对自己就这么干。
//
// 跳过本身是对的（压缩产物上的静态判断没有意义），但"跳了多少、为什么"必须能看见，
// 否则读报告的人会把"没查"当成"没问题"。
{
  const { TOOLS } = await import('../tools/index.mjs');
  const os4 = await import('node:os');
  const d = fs.mkdtempSync(path.join(os4.tmpdir(), 'dsh-skip-'));
  // 一个正常的空 catch（该被报）+ 一个压缩单行文件（该被跳过）
  fs.writeFileSync(path.join(d, 'real.js'),
    'export function f(){try{return g();}catch(e){}}\n');
  fs.writeFileSync(path.join(d, 'bundle.js'),
    'var a=1;' + 'function b(c){return c+1};'.repeat(30) + '\n');

  const tool = TOOLS.find(t => t.id === 'scan_rules');
  const r = await tool.run({ path: d, only: ['silent-catch'] });
  ok('跳过：产物文件不参与结论（findings 只来自真源码）',
    (r.data || []).length === 1 && /real\.js/.test(r.data[0].file || ''),
    JSON.stringify((r.data || []).map(x => path.basename(x.file))));
  ok('跳过：跳过数量与原因要交出来（不是悄悄少扫）',
    r.meta && r.meta.skippedFiles === 1 && Object.keys(r.meta.skippedByReason || {}).length === 1,
    JSON.stringify(r.meta && { n: r.meta.skippedFiles, why: r.meta.skippedByReason }));

  // 体积上限：10MB 的 e2e 转储既不是压缩单行、也不在构建目录里，
  // 靠"像不像产物"识别不出来，只能靠大小兜住。不设这条，实测单个文件 88 秒。
  // 用 maxBytes 直接压到 200 字节来验，不真造一个 2MB 文件。
  const { scan: scanEng } = await import(pathToFileURL(path.join(ENGINE_ROOT, 'lib', 'engine.mjs')).href);
  const big = path.join(d, 'dump.cjs');
  fs.writeFileSync(big, 'const x = 1;\n'.repeat(50));   // 500 字节，不是压缩单行
  const rBig = await scanEng([big], { only: ['silent-catch'], maxBytes: 200 });
  ok('跳过：超过体积上限不扫，理由里写清实际大小和上限',
    (rBig.skipped || []).length === 1 && /KB/.test(rBig.skipped[0].reason) && /上限/.test(rBig.skipped[0].reason),
    JSON.stringify((rBig.skipped || []).map(s => s.reason)));

  // 全部文件都被跳过时，"0 条"绝不能被当成"没问题" ——
  // 这正是 meta.executed 存在的理由，得有一条断言盯着它。
  const onlySkipped = fs.mkdtempSync(path.join(os4.tmpdir(), 'dsh-allskip-'));
  fs.writeFileSync(path.join(onlySkipped, 'bundle.js'),
    'var a=1;' + 'function b(c){return c+1};'.repeat(30) + '\n');
  const rAll = await tool.run({ path: onlySkipped, only: ['silent-catch'] });
  ok('跳过：全被跳过时 executed 必须为假（否则"没查"会被当成"没问题"）',
    rAll.meta && rAll.meta.executed === false && (rAll.data || []).length === 0,
    JSON.stringify(rAll.meta && { executed: rAll.meta.executed, n: (rAll.data || []).length }));
  try { fs.rmSync(onlySkipped, { recursive: true, force: true }); } catch { /* 删不掉不影响结论 */ }
}

// ---------- 外部检查器：没装 ≠ 干净 ----------
//
// 接 oxlint / eslint 进来，是为了不再自己造语言层面的规则。
// 但外部工具有一个共同的坑：**它跑不起来的时候，输出看起来和"没问题"一样。**
//
// 实测 oxlint 的退出码：
//   有问题（warn 级）→ 0      ← 和"干净"一模一样
//   干净            → 0
//   路径不存在      → 1
// 所以"退出码 0"根本不能当成功判据。判"跑成没跑成"只能靠：
// 输出能解析成预期结构 + 里面确实报了扫过几个文件。
//
// 这一组断言就盯这一件事。注意它**不假设**这台机器一定装得起来 ——
// 网络不通、npx 拉不到包都是正常情况。但无论哪种情况，报出来的话必须是对的。
{
  const { TOOLS } = await import('../tools/index.mjs');
  const ext = TOOLS.find(t => t.id === 'scan_external');
  ok('外部检查器：工具已注册', !!ext, TOOLS.map(t => t.id).join(','));
  ok('外部检查器：工具声明了 pathScope=root（能跟着编排注入目标）',
    ext && ext.pathScope === 'root', String(ext && ext.pathScope));

  // ① 检查器名字不在支持列表 → 执行层也要挡住。
  //    不能只靠 schema 的 enum：schema 是第一道防线，但如果哪天有人绕过工具层
  //    直接调 runExternal，第二道必须还在。两层防护不能只做一层。
  const bad = await ext.run({ path: '.', checker: 'nosuchchecker' });
  ok('外部检查器：不支持的检查器名 → 执行层也报没跑成（不只靠 schema 挡）',
    bad && bad.error && bad.code === 'CHECKER_UNAVAILABLE',
    JSON.stringify(bad).slice(0, 160));

  // ② 跑成时要能自证。注意这台机器可能没装 / 没网 —— 那也算合格，
  //    但**报出来的必须是"没跑成"，不能是"0 条"。**
  const bad2 = await ext.run({ path: '.', checker: 'oxlint' });
  ok('外部检查器：跑成了要有自证字段（扫到几个文件）',
    bad2.error || (bad2.meta && bad2.meta.executed === true),
    bad2.error ? `这台机器没跑成（可接受）：${String(bad2.error).slice(0, 80)}`
      : JSON.stringify({ executed: bad2.meta.executed, files: bad2.meta.scannedFiles }));

  // ③ 路径不存在 → 属于"参数错"，必须在执行前就被挡住，不许走到"返回 0 条"
  const osNx = await import('node:os');
  const nxDir = fs.mkdtempSync(path.join(osNx.tmpdir(), 'dsh-nx-'));
  let nxThrew = null;
  try { await ext.run({ path: path.join(nxDir, 'does-not-exist') }); } catch (e) { nxThrew = e; }
  ok('外部检查器：路径不存在 → 执行前就报错（不是返回 0 条被当成干净）',
    !!nxThrew, nxThrew ? String(nxThrew.message).slice(0, 80) : '没抛错，会静默变成 0 条');
  try { fs.rmSync(nxDir, { recursive: true, force: true }); } catch { /* 删不掉不影响结论 */ }

  // ④ 万一跑成了：字段必须齐、严重度不许是 critical
  if (!bad2.error) {
    const d = bad2.data || [];
    ok('外部检查器：每条诊断都带 rule/severity/file/line/message',
      d.length === 0 || d.every(x => x.rule && x.severity && x.file && typeof x.line === 'number' && x.message),
      JSON.stringify((d[0] || {})).slice(0, 200));
    // critical 在这个仓库里只有一个含义：静态可证必崩或数据丢失。
    // 外部规则说 error 不等于这个，降一档更诚实。
    ok('外部检查器：外部规则的严重度不许升到 critical',
      d.every(x => x.severity !== 'critical'),
      JSON.stringify([...new Set(d.map(x => x.severity))]));
    ok('外部检查器：文件名归一化成绝对路径（否则跨目录对比会当成两个文件）',
      d.every(x => !x.file || path.isAbsolute(x.file)),
      JSON.stringify(d.slice(0, 2).map(x => x.file)));
  }
}

// ---------- 召回率：拿答案已知的样本验"它到底查得出查不出" ----------
//
// 这是整个自测里唯一一条"验产品价值"而不是"验代码规矩"的断言。
// 别的断言都只能证明某条逻辑分支在跑，证不了"埋了 8 个雷它能挖出几个"。
//
// 答案不在代码里，在样本的文件标记里（`← [应命中 N]` / `← [不该报 X]`），
// 这样就不会出现"改了几行，答案和样本对不上"的事 —— 那比没答案更糟。
{
  const { scan } = await import(pathToFileURL(path.join(ENGINE_ROOT, 'lib', 'engine.mjs')).href);
  const fixture = path.join(import.meta.dirname, '..', 'fixtures', 'known-bugs.mjs');
  const lines = fs.readFileSync(fixture, 'utf8').split('\n');

  // 解析答案：行号 + 类别。
  // 两条讲究，都是被自己写错撞出来的：
  //   ① 只认具体编号（1/2/3… 和 A/B/C…），不认占位符 N / X ——
  //      文件头里那两行说明恰好写着 `[应命中 N]` `[不该报 X]`，
  //      宽松正则会把说明文字也算成答案（第一次错成 9/7）。
  //   ② 跳过"反引号里"的那两行 —— 说明文字把标记写在反引号内当作示例，
  //      而 X 是大写字母，[A-Z] 照样吃得到（第二次错成 8/7）。
  const must = [], mustNot = [];
  lines.forEach((l, i) => {
    const ln = i + 1;
    const at = l.indexOf('←');
    if (at < 0) return;
    if (l.slice(0, at).includes('`')) return; // 文档示例，不是答案
    if (/←\s*\[应命中\s*\d+\]/.test(l)) must.push(ln);
    else if (/←\s*\[不该报\s*[A-Z]\]/.test(l)) mustNot.push(ln);
  });

  ok('召回样本：答案标记齐全（9 应命中 + 7 不该报）',
    must.length === 9 && mustNot.length === 7,
    `实际 ${must.length} / ${mustNot.length}`);

  const res = await scan([fixture]);
  const findings = res.findings || [];

  // 就近归属：每条命中只算给离它最近的标记。
  //
  // 为什么不用固定窗口：userCache(L92) 和 sessionMap(L94) 只隔 2 行，
  // ±3 的窗口会让 userCache 那条命中同时算进 sessionMap 的"不该报"里，
  // 于是明明没误报也报误报。窗口调窄又接不住"规则报语句起始行"的偏移。
  // 就近归属两头都对：命中只能记给一个标记，谁近算谁的。
  const all = must.map(ln => ({ ln, kind: 'must' })).concat(mustNot.map(ln => ({ ln, kind: 'mustNot' })));
  const hit = new Map(); // 标记行 -> 命中条数
  const orphan = [];     // 附近没有任何标记的命中，也是问题（既非应命中也不该报）
  for (const f of findings) {
    let best = null, bestD = Infinity;
    for (const m of all) {
      const d = Math.abs(f.line - m.ln);
      if (d < bestD) { bestD = d; best = m; }
    }
    // 超过 30 行说明这条命中不在任何考点附近，单独拎出来
    if (!best || bestD > 30) { orphan.push(`L${f.line} ${f.rule}`); continue; }
    hit.set(best.ln, (hit.get(best.ln) || 0) + 1);
    if (best.kind === 'mustNot' && !(f._assigned)) f._assigned = true;
  }

  const missed = must.filter(ln => !hit.has(ln));
  ok('召回样本：9 处该命中的全部命中（漏报即为不合格）',
    missed.length === 0,
    `漏了第 ${missed.join('、')} 行`);

  const falsePos = mustNot.filter(ln => hit.has(ln));
  ok('召回样本：7 处不该报的没有误报',
    falsePos.length === 0,
    `误报第 ${falsePos.join('、')} 行`);

  ok('召回样本：没有落在任何考点外的多余命中',
    orphan.length === 0, orphan.join(' | '));

  ok('召回样本：总条数等于埋的个数（多报少报都要看得见）',
    findings.length === must.length,
    `报出 ${findings.length} 条，埋了 ${must.length} 个`);

  // 严重度不许降级：critical 那条是最重的判断依据，降成 high 就等于降级了结论
  const typeBug = (res.findings || []).find(f => f.rule === 'type-misuse');
  ok('召回样本：critical 级缺陷的严重度不许被降级',
    typeBug && typeBug.severity === 'critical',
    typeBug ? `${typeBug.rule} / ${typeBug.severity}` : '压根没报');

  ok('召回样本：规则没崩（ruleErrors 为空）',
    (res.ruleErrors || []).length === 0,
    JSON.stringify(res.ruleErrors || []).slice(0, 200));
}

// ---------- 端到端：模型漏拆的检查类，必须由代码补上并真的查出问题 ----------
//
// 上面那条"覆盖度"验的是函数本身，这条验的是它真的能改变结论。
// 剧本故意只拆 4 个域、缺 type_misuse —— 而样本里恰好埋了一个 critical。
// 没有补齐机制，这份带必崩缺陷的代码会被判「能上」。
{
  const { run } = await import('../lib/orchestrator.mjs');
  const { TOOLS, CATALOG } = await import('../tools/index.mjs');
  const os = await import('node:os');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-recall-'));
  const fixture = path.join(import.meta.dirname, '..', 'fixtures', 'known-bugs.mjs');

  const script = {
    split_domains: [{ domains: [
      { id: 'sw', question: '哪些地方吞异常', doneWhen: '列出空 catch', capability: 'silent_catch' },
      { id: 'rf', question: '哪些函数过长', doneWhen: '列出超阈值函数', capability: 'runaway_function' },
    ] }],
    plan: [
      { tool: 'scan_rules', args: { only: ['silent-catch'] }, why: '吞异常' },
      { tool: 'scan_rules', args: { only: ['runaway-function'] }, why: '函数规模' },
      { tool: 'scan_rules', args: { only: ['type-misuse'] }, why: '补齐的域' },
      { tool: 'scan_rules', args: { only: ['unbounded-cache'] }, why: '补齐的域' },
      { tool: 'scan_rules', args: { only: ['no-guard'] }, why: '补齐的域' },
    ],
    // 剧本故意撒谎：说"能上"，且一条结论都不给
    summarize: [{ verdict: '能上', conclusions: [], gaps: [] }],
  };

  const out = await run({
    goal: '验证漏拆的检查类会不会被补齐并影响判定',
    target: fixture, tools: TOOLS, catalog: CATALOG,
    runDir: path.join(tmp, 'run'), mode: 'mock', mockScript: script,
  });

  const doms = (() => {
    try {
      const ev = fs.readFileSync(out.traceFile, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
      return (ev.find(e => e.kind === 'final') || {}).domainResults || [];
    } catch { return []; }
  })();
  ok('端到端：剧本只拆 2 个域，实际把 5 类全查了',
    CATALOG.filter(c => c.rule).every(c =>
      doms.some(d => Array.isArray(d.evidence) && d.evidence.some(e => e && e.rule === c.rule))),
    `实际 ${doms.length} 个域：${doms.map(d => d.id).join(', ')}`);

  const texts = (out.report?.conclusions || []).map(c => c.text).join(' ');
  ok('端到端：补齐的域真的查出了那个 critical（不是补了个空壳）',
    /type-misuse/.test(texts) || (out.report?.conclusions || []).some(c => /类型|isSale7/.test(c.text)),
    texts.slice(0, 300));

  ok('端到端：判定被证据改掉（剧本说能上，证据里有 critical）',
    out.report?.verdict === '不能上',
    `实际判定：${out.report?.verdict}`);

  ok('端到端：缺口里点名"这几类是补的"',
    (out.report?.gaps || []).some(g => /能力目录补/.test(g)),
    JSON.stringify(out.report?.gaps || []).slice(0, 300));

  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* 删不掉不影响结论 */ }
}

// ---------- 端到端：跳过的文件要写进报告，且不能因多域重复计数 ----------
//
// 只在工具层断言不够：那条消息得真的走到"人看的那几行字"里。
// 而 5 个域各扫同一个目标，跳过的是同一批文件 —— 按域累加会把 1 说成 2，
// 报告上说"另有 2 个文件没扫"就成了另一个错。
{
  const { run } = await import('../lib/orchestrator.mjs');
  const { TOOLS, CATALOG } = await import('../tools/index.mjs');
  const os5 = await import('node:os');
  const d5 = fs.mkdtempSync(path.join(os5.tmpdir(), 'dsh-skipgap-'));
  fs.writeFileSync(path.join(d5, 'real.js'), 'export function f(){try{return g();}catch(e){}}\n');
  fs.writeFileSync(path.join(d5, 'bundle.js'),
    'var a=1;' + 'function b(c){return c+1};'.repeat(30) + '\n');

  const script = {
    split_domains: [{ domains: [
      { id: 'sw', question: '哪些地方吞异常', doneWhen: '列出空 catch', capability: 'silent_catch' },
      { id: 'rf', question: '哪些函数过长', doneWhen: '列出超阈值函数', capability: 'runaway_function' },
    ] }],
    plan: [
      { tool: 'scan_rules', args: { only: ['silent-catch'] }, why: '吞异常' },
      { tool: 'scan_rules', args: { only: ['runaway-function'] }, why: '函数规模' },
    ],
    summarize: [{ verdict: '有条件上', conclusions: [{ domain: 'sw', text: '有 1 处空 catch' }], gaps: [] }],
  };

  const out = await run({
    goal: '验证跳过的文件会不会出现在报告里',
    target: d5, tools: TOOLS, catalog: CATALOG,
    runDir: path.join(d5, 'run'), mode: 'mock', mockScript: script,
  });

  const gs = out.report?.gaps || [];
  ok('端到端：跳过的文件出现在报告缺口里（不是只烂在返回值里）',
    gs.some(g => /另有 1 个文件没扫/.test(g)), JSON.stringify(gs).slice(0, 300));
  ok('端到端：跳过数按目标去重（两个域扫同一目录，不能说成 2 个）',
    !gs.some(g => /另有 [2-9]\d* 个文件没扫/.test(g)), JSON.stringify(gs).slice(0, 300));

  try { fs.rmSync(d5, { recursive: true, force: true }); } catch { /* 删不掉不影响结论 */ }
}

// ---------- 对账单：四层断哪一层，都要自己现形 ----------
//
// 这四类漏洞我以前都是"事后想起来才去核对"发现的。那说明它们不该靠人想。
// 每一层故意断一次，看这张表报不报。
{
  const { CATALOG } = await import('../tools/index.mjs');
  const caps = CATALOG.filter(c => c.rule);
  const one = caps[0].id;

  const ev = [
    { rule: 'silent-catch', severity: 'high', file: 'a.js', line: 33, message: '空 catch' },
    { rule: 'silent-catch', severity: 'high', file: 'a.js', line: 49, message: '空 catch' },
  ];

  // ① 全通：一类一个域，查到了，都说到了
  const healthy = buildCoverageLedger(CATALOG,
    caps.map(c => ({ id: c.id, capability: c.id })),
    caps.map(c => ({ id: c.id, status: 'ok', evidence: ev })),
    caps.map(c => ({ domain: c.id, text: 'L33、L49 两处都是空 catch' })));
  ok('对账：全查清 → complete 为真，不出缺口',
    healthy.complete === true && healthy.broken === 0,
    JSON.stringify(healthy.rows.filter(r => r.gaps.length)));

  // ② 整类没有域认领（这轮 type_misuse 连丢三轮就是这种）
  const noDomain = buildCoverageLedger(CATALOG,
    caps.slice(1).map(c => ({ id: c.id, capability: c.id })),
    caps.slice(1).map(c => ({ id: c.id, status: 'ok', evidence: ev })),
    caps.slice(1).map(c => ({ domain: c.id, text: 'L33、L49' })));
  ok('对账：整类没有域认领 → 报出来（不是静默消失）',
    noDomain.complete === false && noDomain.uncovered === 1
      && noDomain.rows.find(r => r.capability === one)?.gaps.some(g => /没有任何域认领/.test(g)),
    JSON.stringify(noDomain.rows.find(r => r.capability === one)));

  // ③ 域有了但没跑成
  const failed = buildCoverageLedger(CATALOG,
    caps.map(c => ({ id: c.id, capability: c.id })),
    caps.map((c, i) => i === 0
      ? { id: c.id, status: 'failed', reason: '工具参数传成了目录' }
      : { id: c.id, status: 'ok', evidence: ev }),
    caps.map(c => ({ domain: c.id, text: 'L33、L49' })));
  ok('对账：域没跑成 → 报出来，并带上原因',
    failed.uncovered === 1
      && /工具参数传成了目录/.test(failed.rows.find(r => r.capability === one)?.gaps.join(' ') || ''),
    JSON.stringify(failed.rows.find(r => r.capability === one)?.gaps));

  // ④ 报 ok 但 0 条证据（这个 ok 本身不可信）
  const hollow = buildCoverageLedger(CATALOG,
    caps.map(c => ({ id: c.id, capability: c.id })),
    caps.map((c, i) => i === 0 ? { id: c.id, status: 'ok', evidence: [] } : { id: c.id, status: 'ok', evidence: ev }),
    caps.map(c => ({ domain: c.id, text: 'L33、L49' })));
  ok('对账：报 ok 但 0 条证据 → 判这个 ok 不可信',
    hollow.rows.find(r => r.capability === one)?.gaps.some(g => /不可信/.test(g)),
    JSON.stringify(hollow.rows.find(r => r.capability === one)));

  // ⑤ 证据 2 条只解释 1 条（这轮最隐蔽的漏报）
  const halfSaid = buildCoverageLedger(CATALOG,
    caps.map(c => ({ id: c.id, capability: c.id })),
    caps.map(c => ({ id: c.id, status: 'ok', evidence: ev })),
    caps.map(c => ({ domain: c.id, text: 'L33 是空 catch' })));
  ok('对账：证据 2 条只说 1 条 → 报"有 1 条既没解释也没补上"',
    halfSaid.unexplained === caps.length
      && /没被解释也没被补上/.test(halfSaid.rows[0].gaps.join(' ')),
    JSON.stringify(halfSaid.rows[0].gaps));

  // 兜底必须能让人直接动手：说清是哪几条，不能只说"有问题"。
  // 实测：把域内补全故意弄坏后，报告只说"4 条既没被解释也没被补上"，不说哪 4 条，
  // 而补全坏掉恰恰是最需要兜底的时候 —— 那时人只能自己去翻证据。
  ok('对账：账面对不上时要给出具体行号（补全坏掉时这是唯一线索）',
    /没被解释也没被补上：L49/.test(halfSaid.rows[0].gaps.join(' ')),
    JSON.stringify(halfSaid.rows[0].gaps));

  // ⑤b 补上的那些要算进账 —— 否则报告会同时说"已补上 4 处"和"还有 1 条没解释"，
  // 两句话打架。第一版就是让对账单去解析补全生成的文本，于是数错了。
  const filledIn = buildCoverageLedger(CATALOG,
    caps.map(c => ({ id: c.id, capability: c.id })),
    caps.map(c => ({ id: c.id, status: 'ok', evidence: ev })),
    caps.map(c => ({ domain: c.id, text: 'L33 是空 catch' })),
    Object.fromEntries(caps.map(c => [c.id, [49]])));
  ok('对账：代码补上的行算进账（不重复报同一个问题）',
    filledIn.complete === true && filledIn.rows[0].filledByCode === 1
      && filledIn.rows[0].mentionedByModel === 1,
    JSON.stringify(filledIn.rows[0]));

  // ⑥ clean 域不该被当成"没解释"——它本来就没有证据可解释
  const allClean = buildCoverageLedger(CATALOG,
    caps.map(c => ({ id: c.id, capability: c.id })),
    caps.map(c => ({ id: c.id, status: 'clean', evidence: '已查，未发现' })),
    caps.map(c => ({ domain: c.id, text: '已检查，未发现此类问题' })));
  ok('对账：clean 域不算缺口（查了没有 ≠ 没查）',
    allClean.complete === true, JSON.stringify(allClean.rows.filter(r => r.gaps.length)));

  // ⑦ 缺口要真的进报告（表只有我自己看得见就等于没有）
  ok('对账：缺口能翻成人话塞进报告',
    ledgerGaps(noDomain).some(g => /没有任何域认领/.test(g)),
    JSON.stringify(ledgerGaps(noDomain)));
}

// ---------- 灯板：三态不许混，灰不许当绿 ----------
//
// 这一组必须走子进程跑真命令，不能 import 判据函数。
// 理由：灯板的价值全在"跑出来的那一行字和那个退出码"，
// 而这两样恰好是单元测试最容易测不到的部分（内部函数对了，渲染/退出码错了，人看到的就是错的）。
{
  const CHECKUP = path.join(import.meta.dirname, 'checkup.mjs');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'checkup-selftest-'));

  // 每个夹具一个目录，互相不干扰；全部建在系统临时目录，绝不进仓库。
  const makeCase = (name, files) => {
    const dir = path.join(tmpRoot, name);
    fs.mkdirSync(dir, { recursive: true });
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
    }
    return dir;
  };

  const runBoard = (dir, args = ['--json']) => {
    try {
      const out = execFileSync(process.execPath, [CHECKUP, dir, ...args],
        { encoding: 'utf8', timeout: 180000, stdio: ['ignore', 'pipe', 'pipe'] });
      return { code: 0, out };
    } catch (e) {
      return { code: typeof e.status === 'number' ? e.status : -1, out: `${e.stdout || ''}${e.stderr || ''}` };
    }
  };
  const parse = (out) => { try { return JSON.parse(out); } catch { return null; } };
  const byId = (payload, id) => (payload?.results || []).find(r => r.id === id);

  // ① 干净但"判不了"的目标：没有任何红，但缺 git / package.json → 必须是 2，不是 0
  const grayDir = makeCase('gray-only', {
    'ok.js': 'function add(a, b) {\n  return a + b;\n}\nmodule.exports = { add };\n',
  });
  const grayRun = runBoard(grayDir);
  const grayPayload = parse(grayRun.out);
  ok('灯板：没有红但有几项判不了 → 退出码 2（灰不许当绿）',
    grayRun.code === 2 && grayPayload?.tally.red === 0 && grayPayload?.tally.gray > 0,
    `code=${grayRun.code} tally=${JSON.stringify(grayPayload?.tally)}`);

  // ② 三态只能有三种，且"没查成"必须给出为什么 —— 空的灰就是黑箱
  const states = (grayPayload?.results || []).map(r => r.state);
  ok('灯板：状态只允许 green/red/gray 三种',
    states.length > 0 && states.every(s => ['green', 'red', 'gray'].includes(s)),
    JSON.stringify([...new Set(states)]));
  const emptyGray = (grayPayload?.results || []).filter(r => r.state === 'gray' && !String(r.why || '').trim());
  ok('灯板：每一盏灰灯都说得出为什么判不了（空灰 = 黑箱）',
    emptyGray.length === 0, JSON.stringify(emptyGray.map(r => r.id)));

  // ③ 每条都要带判据原文，且标明是客观还是经验阈值 —— 否则人没法反驳这个灯
  const noRule = (grayPayload?.results || []).filter(r =>
    !String(r.rule || '').trim() || !['absolute', 'empirical'].includes(r.basis));
  ok('灯板：每条都带判据原文 + 可靠度标注', noRule.length === 0, JSON.stringify(noRule.map(r => r.id)));

  // ④ 经验阈值那几条，阈值数字必须写在卡片上（不然"可调"就是空话）
  const empiricalBad = (grayPayload?.results || []).filter(r =>
    r.basis === 'empirical' && !/\d/.test(String(r.rule || '')));
  ok('灯板：经验阈值的卡片里必须出现具体数字', empiricalBad.length === 0,
    JSON.stringify(empiricalBad.map(r => r.id)));

  // ⑤ 真有红 → 退出码 1（且红的是那一项，不是随便哪一项）
  const lossDir = makeCase('data-loss', {
    'boom.js': "const fs = require('fs');\nfunction loadConfig(p) {\n  let txt = '';\n"
      + "  try { txt = fs.readFileSync(p, 'utf8'); } catch { txt = ''; }\n"
      + '  return JSON.parse(txt || "{}");\n}\n'
      + 'function saveConfig(p, obj) {\n  try { return fs.writeFileSync(p, JSON.stringify(obj)); } catch { return null; }\n}\n'
      + 'module.exports = { loadConfig, saveConfig };\n',
  });
  const lossRun = runBoard(lossDir);
  const lossPayload = parse(lossRun.out);
  ok('灯板：读失败当空、覆盖写回同一文件 → 数据丢失那盏是红的',
    lossRun.code === 1 && byId(lossPayload, 'data_loss')?.state === 'red',
    `code=${lossRun.code} state=${byId(lossPayload, 'data_loss')?.state}`);

  // ⑥ 密度判据的分母必须是真的数出来的行数（分母为 0 会让任何代码都"通过"）
  ok('灯板：密度判据的分母是真数出来的行数',
    (lossPayload?.scale?.lines || 0) > 0 && (lossPayload?.scale?.files || 0) > 0,
    JSON.stringify(lossPayload?.scale));

  // ⑦ 硬编码凭据：文档里的占位符不报，真凭据必须报
  //    （这一条是被自己的灯板打红两次之后才补的测试：一次扫到注释里的例子，
  //      一次扫到判据原文里的 `scheme://user:pass@host`）
  const docOnly = makeCase('secret-doc', {
    'doc.js': "const a = 'mysql://user:pass@localhost/demo';\nconst b = 'postgres://username:password@db/app';\n",
  });
  const realKey = makeCase('secret-real', {
    // 这里必须拼起来写：源码行里出现完整凭据字面量，会被本仓库自己的灯板判红。
    // 实测踩过 —— 加完这条测试，自己那盏"没有硬编码密钥"立刻变红，命中行就是这一行。
    'conf.js': "const a = '" + 'mysql://' + 'root:hunter2x' + '@10.20.30.40:3306/prod' + "';\n",
  });
  const docPayload = parse(runBoard(docOnly).out);
  const realPayload = parse(runBoard(realKey).out);
  ok('灯板：文档占位符（user:pass@host）不算硬编码密钥',
    byId(docPayload, 'no_hardcoded_secret')?.state === 'green',
    JSON.stringify(byId(docPayload, 'no_hardcoded_secret')));
  ok('灯板：真连接串里的账号密码仍然报红（放行不能放过真的）',
    byId(realPayload, 'no_hardcoded_secret')?.state === 'red',
    JSON.stringify(byId(realPayload, 'no_hardcoded_secret')));

  // ⑧ 参数：认不出的旗标要报错，不能静默忽略
  //    （静默忽略 = 用户以为调了参数，其实没调 —— 和工具里 silent catch 是同一类错）
  const badFlag = runBoard(grayDir, ['--nope']);
  ok('灯板：未知参数直接报错（退出码 64），不静默忽略',
    badFlag.code === 64, `code=${badFlag.code}`);

  // ⑨ --html 不带输出路径时要有默认落点，且能写出来
  const htmlCwd = makeCase('html-cwd', {});
  const bare = runBoard(grayDir, ['--html']);
  const defaultHtml = path.join(import.meta.dirname, '..', 'checkup-report.html');
  ok('灯板：--html 不带路径 → 用默认文件名，不崩',
    bare.code === 2 && fs.existsSync(defaultHtml),
    `code=${bare.code} exists=${fs.existsSync(defaultHtml)}`);
  if (fs.existsSync(defaultHtml)) fs.rmSync(defaultHtml, { force: true });

  // ⑩ --json 和 --html 同时给，文件也要写（早退吞掉落盘 = 悄悄不干活）
  const bothOut = path.join(htmlCwd, 'board.html');
  const both = runBoard(grayDir, ['--json', '--html', bothOut]);
  ok('灯板：--json 与 --html 同时给时，灯板文件照样落盘',
    fs.existsSync(bothOut) && both.code === 2, `code=${both.code} exists=${fs.existsSync(bothOut)}`);

  // ⑩b 输出目录不存在时要自己建
  //     这一条是"从远端 clone 复验"才暴露的：本地能跑，是因为 out/ 目录早就存在
  //     而且被 gitignore 了；clone 下来没有这个目录，直接 ENOENT 崩掉。
  //     "在我机器上没问题"的典型形态。
  const deepOut = path.join(htmlCwd, 'nested', 'deeper', 'board.html');
  const deep = runBoard(grayDir, ['--html', deepOut]);
  ok('灯板：输出目录不存在时自己建（不靠本地遗留的目录）',
    fs.existsSync(deepOut) && deep.code === 2, `code=${deep.code} exists=${fs.existsSync(deepOut)}`);

  // ⑪ 落盘的灯板要自带"没查成不是通过"这句 —— 截图/转给别人时不能丢这个前提
  const htmlText = fs.existsSync(bothOut) ? fs.readFileSync(bothOut, 'utf8') : '';
  ok('灯板：HTML 自带"没查成不是通过"的说明',
    /没查成.*不是通过|不是通过.*没查成/.test(htmlText), `${htmlText.length} 字节`);

  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

console.log('');
console.log(fail === 0 ? '自测全通过' : `自测失败 ${fail} 条`);
process.exit(fail ? 1 : 0);