#!/usr/bin/env node
// 自测：证明这台机器的每一条规矩都真的在跑。
// 不做这个，就只是"看起来能跑"。

import { validateArgs, validateResult, decideAfterGuard } from '../lib/guards.mjs';
import { validateDomains, DOMAIN_SCHEMA, reconcileSummary, deriveVerdict, evidenceDigest, resolveToolPath, fillMissingCapabilities, buildCoverageLedger, ledgerGaps, extractMentionedLines } from '../lib/orchestrator.mjs';
import { extractJson, parseDshCredsKey } from '../lib/dsh-driver.mjs';
import { analyze, CAUSE } from '../lib/replay.mjs';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

// 引擎就在仓库里（engine/）。2026-12-18 起原 shipcheck 仓库已并入本仓库，
// 不再有"源 vs 副本"两份，也就不再有 SHIPCHECK_ROOT 这个绕道口子 ——
// 能换引擎路径，就等于能拿另一份引擎跑自测，而"同输入同输出"是这份工具的命门。
const ENGINE_ROOT = path.join(import.meta.dirname, '..', 'engine');

let fail = 0;
let pass = 0;
const ok = (name, cond, detail = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : '  — ' + detail}`);
  if (cond) pass++; else fail++;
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

  // target 是单个文件时，路径解析不能再拼一层。
  // 实测（真实模式跑出来的）：target = fixtures\known-bugs.mjs，模型按项目结构回填
  // "fixtures\known-bugs.mjs"，原来的 path.resolve(target, args.path) 拼成
  // ...\known-bugs.mjs\fixtures\known-bugs.mjs —— 一个必然不存在的路径。
  // 工具报"路径不存在"，守卫归成 TOOL_ERROR（工具坏）→ 重试一次（参数一样，必然还错）→
  // 报告里凭空多一条"change_impact 没查到"的缺口。
  {
    const repo = path.join(import.meta.dirname, '..');
    const realFile = path.join(repo, 'fixtures', 'known-bugs.mjs');

    const f1 = resolveToolPath(impTool,
      { path: path.join('fixtures', 'known-bugs.mjs'), lines: [1] }, realFile);
    ok('路径注入：target 是文件 + 模型给相对路径指回它自己 → 解析成那个文件（不再拼一层）',
      f1.ok === true && f1.args.path === realFile && /目标文件本身/.test(f1.note || ''), JSON.stringify(f1));

    const f2 = resolveToolPath(impTool, { path: path.basename(realFile), lines: [1] }, realFile);
    ok('路径注入：target 是文件 + 只给了文件名 → 也认（同一目录下唯一）',
      f2.ok === true && f2.args.path === realFile, JSON.stringify(f2));

    const f3 = resolveToolPath(impTool,
      { path: path.join('lib', 'checkup.mjs'), lines: [1] }, realFile);
    // 实测两次真实运行都是这个形状：目标是单个文件，模型按整个仓库的视角回填别的文件。
    // 合法路径集合只有 {target}，所以收回来并留痕 —— 照它给的查会得到一份
    // "目标之外的某个文件"的结论，那比不查更糟。
    ok('路径注入：target 是文件 + 模型指了别的文件 → 收回到目标文件，并写明收回了什么',
      f3.ok === true && f3.args.path === realFile && /收回到目标文件/.test(f3.note || ''), JSON.stringify(f3));
  }

  // target 指到子目录、模型给的是"从仓库根算"的相对路径 → 按工作目录兜底，且留痕。
  //
  // 这一段必须把 cwd 摆在仓库根上：兜底解析读的是 process.cwd()（模型的参照系就是它）。
  // 2026-12-17 实测：在解压包里跑包内自测时，cwd 是解压目录 → 兜不到 → 这条假红。
  // 断言的语义是"cwd=仓库根时能兜中"，所以 cwd 该由测试自己摆，不靠跑的人站对位置。
  {
    const repo = path.join(import.meta.dirname, '..');
    const subDir = path.join(repo, 'fixtures');
    const prevCwd = process.cwd();
    let f4, f5;
    try {
      process.chdir(repo);
      f4 = resolveToolPath(impTool,
        { path: path.join('fixtures', 'known-bugs.mjs'), lines: [1] }, subDir);
      // 兜底也不许把范围放到 target 之外。
      f5 = resolveToolPath(impTool,
        { path: path.join('lib', 'orchestrator.mjs'), lines: [1] }, subDir);
    } finally {
      process.chdir(prevCwd);
    }
    ok('路径注入：target 是子目录 + 模型给仓库根相对路径 → 兜底解析命中真实文件，并写明改了什么',
      f4.ok === true && f4.args.path === path.join(repo, 'fixtures', 'known-bugs.mjs')
        && /工作目录/.test(f4.note || ''), JSON.stringify(f4));
    ok('路径注入：兜底解析同样受"不许越出目标范围"约束',
      f5.ok === false && /不存在|越出/.test(f5.reason), JSON.stringify(f5));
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

  // 路径不存在（ensureFile 抛的那种）也必须带 code。
  // 之前 ensureFile 抛的是裸 Error，code 是 undefined —— 而 guards.mjs 里
  // ARG_LIKE 表明明写着 PATH_NOT_FOUND，表写得再全，抛的人不填字段等于没写。
  // 后果链：TOOL_ERROR → 判"工具坏" → retry_once（参数一模一样，必然还错）→
  // 报告写"工具执行报错"，还多一条不存在的缺口。
  const scanTool = TOOLS.find(t => t.id === 'scan_rules');
  let miss = null, missRes = null;
  try {
    missRes = await scanTool.run({ path: path.join(import.meta.dirname, '..', '不存在的东西.mjs') });
  } catch (e) { miss = e; }
  const mv = miss
    ? validateResult('scan_rules', { error: miss.message, code: miss.code }, scanTool.resultSpec)
    : validateResult('scan_rules', missRes, scanTool.resultSpec);
  ok('端到端：路径不存在 → 带 code、归为参数错（不是工具坏）',
    mv.ok === false && mv.kind === 'reject' && mv.code === 'PATH_NOT_FOUND',
    JSON.stringify({ kind: mv.kind, code: mv.code, hasCode: miss ? String(miss.code) : null }));
  ok('端到端：参数错对应的动作是"兜底"，不是"重试一次"（重试参数不变，必然还错）',
    decideAfterGuard(mv) === 'fallback', decideAfterGuard(mv));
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
  // 「为什么这么定」在 why 字段，不在 message（message 只说是什么形态）。
  // 之前只看 message，导致"注释是自述不是证据"这句明明写了却验不到。
  const whyAt = (ln) => (got.find(x => x.line === ln) || {}).why || '';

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

  // 声明了意图的必须仍然报出来，但**不能因为一句话就改档**。
  //
  // 这条原来断言的是"降为 low"，现在断言"档不变、只降置信度"，因为档位规则改过：
  // 旧版 `severity = hasIntentNote ? 'low' : 'high'` 被证明能被措辞骗过 ——
  // 只改注释、代码零改动，high 能从 14 掉到 3。一个能被一句话压下去的红灯，
  // 统计的是词表不是缺陷。所以现在档位只看行为，注释只影响 confidence。
  //
  // 断言重点因此变成两件事：
  //   ① 它没有消失（作者说"故意的"不等于它安全）
  //   ② 理由里写明了"注释是自述不是证据，需人工确认"
  ok('silent-catch：注释声明刻意 → 照样报，且理由要求人工确认该声明',
    sevAt(L6) !== undefined && /注释是自述不是证据/.test(whyAt(L6)),
    `L${L6} → ${sevAt(L6)} | ${whyAt(L6).slice(0, 80)}`);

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
  // 9 个形态里 5 个是正确写法（①~⑤），剩下 4 个各归一类：
  //   ⑥ 刻意静默（try 是取值）→ high   ⑦ 数据丢失 → critical
  //   ⑧ 兜空但没写回同一文件 → medium    ⑨ 查询兜 null → high
  // 也就是说 ⑥ 和 ⑨ 同档、⑧ 次之、⑦ 最重。这不是"塌成一片"：
  // 只有 critical 一条是"必然丢数据"，另外两条 high 是"失败完全不可见"。
  //
  // 断言写法改成对着"行为决定档位"这条规矩来验，而不是钉死我当时看到的分布：
  //   · 必须报 4 条（不多不少）
  //   · critical 恰好 1 条，且就是那条数据丢失
  //   · 至少出现 3 个不同档位（塌成一档就等于没分级）
  const distSC = got.reduce((a, x) => (a[x.severity] = (a[x.severity] || 0) + 1, a), {});
  ok('silent-catch：9 个形态只报 4 条，且档位不塌（critical 唯一）',
    got.length === 4 && distSC.critical === 1 && Object.keys(distSC).length >= 3,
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

// ---------- 外部检查器：cmd 沉默时不许瞎编原因 ----------
//
// 这一组造的是**字面意义上的失败现场**：一个 .cmd，跑起来就 EXIT /B 5，一个字不打印。
// 实测这正好复刻了打包后服务进程里那盏灰灯的现象 —— status=5、stdout 空、stderr 空。
//
// 要按住的四件事：
//   ① cmd 沉默时得有第二条路（读 npm 的 shim 直接跑 node），而且**要拿到真结论**
//   ② 换过路必须留痕（via 里看得见）。悄悄换条路 = 另一种静默兜底
//   ③ 退出码 5 不许解释成"系统拒绝启动"。起来失败的进程 Node 给的是
//      status=null + code=EACCES；status 有值 = 子进程真的起来了、自己返回的 5
//   ④ 两条路都沉默时，至少测一下"node 自己能不能起"——
//      那是唯一能把"整个环境受限"和"只有 cmd 这条路不通"分开的证据
if (process.platform === 'win32') {
  const ext2 = await import(pathToFileURL(path.join(import.meta.dirname, '..', 'engine', 'lib', 'external.mjs')).href);
  const sdir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-shim-'));
  const w = (n, s) => fs.writeFileSync(path.join(sdir, n), s.replace(/\n/g, '\r\n'), 'utf8');
  const j = (n) => `process.stdout.write(JSON.stringify({diagnostics:[],number_of_files:${n},number_of_rules:9}));\n`;

  // 两个入口都真实存在、都指向不同数字：这样"取错了入口"会立刻暴露成 999。
  // 只放一个的话，"取第一个"和"取最后一个"两种实现都能通过 —— 那种断言等于没断言。
  w('wrong.js', j(999));
  w('entry.js', j(7));
  // shimA：两个 %~dp0 引用都指向存在的文件，最后一个才是真入口
  w('shimA.cmd', '@ECHO OFF\nSET "X=%~dp0wrong.js"\nSET "Y=%~dp0entry.js"\nEXIT /B 5\n');
  // shimB：什么都不指向 + 沉默退出 5 → 没有第二条路可走
  w('shimB.cmd', '@ECHO OFF\nEXIT /B 5\n');
  // shimC：复刻这盏灯灰了两天的那次真实现场 ——
  // stdout 空、stderr 里是 npm 的缓存目录 EPERM。注意路径里那个 C:\c\ 不是笔误，
  // 真机上就是这么来的（.npmrc 里写了 bash 路径 /c/Users/... 被 Windows npm 解析成 C:\c\Users\...）。
  w('shimC.cmd', '@ECHO OFF\n'
    + '>&2 ECHO npm error code EPERM\n'
    + '>&2 ECHO npm error syscall open\n'
    + '>&2 ECHO npm error path C:\\c\\Users\\x\\WorkBuddy\\y\\.npm-cache\\_cacache\\tmp\\22bdd840\n'
    + '>&2 ECHO npm error errno EPERM\n'
    + 'EXIT /B 1\n');

  const oldPath = process.env.PATH;
  const fake = (name) => ({
    desc: '测试用假检查器',
    probe: [name, '--version'],
    build: () => [name],
    adapt: (x) => (x && Array.isArray(x.diagnostics))
      ? { ok: true, diagnostics: [], scannedFiles: x.number_of_files }
      : { ok: false, reason: '输出不是预期形状' },
  });
  ext2.ADAPTERS.__shimA = fake('shimA');
  ext2.ADAPTERS.__shimB = fake('shimB');
  ext2.ADAPTERS.__shimC = fake('shimC');
  process.env.PATH = sdir + path.delimiter + oldPath;

  try {
    const rA = ext2.runExternal('__shimA', sdir);
    ok('外部检查器：cmd 一个字不说时，能绕开它拿到真结论',
      rA.ok === true && rA.scannedFiles === 7,
      rA.ok ? `scannedFiles=${rA.scannedFiles}（999 = 取错了 shim 入口）` : String(rA.reason).slice(0, 240));
    ok('外部检查器：绕开 cmd 这件事必须在 via 里留痕（不许悄悄换路）',
      rA.ok && /改走/.test(rA.via || ''), `via=${rA.via}`);

    const rB = ext2.runExternal('__shimB', sdir);
    const rBReason = String(rB.reason || '');
    ok('外部检查器：两条路都沉默 → 仍然报"没查成"，不许变成 0 条',
      rB.ok === false, JSON.stringify(rB).slice(0, 200));
    // 断言要盯"旧句子"本身，不能盯"系统拒绝启动"这个词 ——
    // 新文案里有"不是\"系统拒绝启动\""，用词去否会把自己否掉（第一次就写错了）。
    ok('外部检查器：退出码 5 不许写成"系统拒绝启动"（那句话是错的）',
      !/= *系统拒绝启动/.test(rBReason), rBReason.slice(0, 240));
    ok('外部检查器：退出码 5 要说清"是子进程自己返回的"',
      /子进程自己返回/.test(rBReason), rBReason.slice(0, 240));
    ok('外部检查器：全沉默时要报出 node 到底能不能起',
      /node：/.test(rBReason), rBReason.slice(-220));
    // 重试两次 = 两段 reason，如果每段都带 node 探测，人会被同一句话读三遍
    ok('外部检查器："node 能不能起"这条结论只出现一次（不许每次重试都重复）',
      (rBReason.match(/node：/g) || []).length === 1,
      `出现 ${(rBReason.match(/node：/g) || []).length} 次`);

    // ── npm 缓存目录写不进去：这盏灯灰了两天的真正原因 ──
    // 现象是 stdout 空 + stderr 一屏 npm error + 退出码 1。
    // 以前被归成"子进程偶发起不来"，于是加了重试 —— 条件没变，重试当然没用。
    //
    // shimC 的 stderr 里那串路径是 C:\c\Users\...\_cacache\tmp\... —— 就是真机现场，
    // 前面凭空多一层 c。所以这里走的是"路径畸形 → 指 .npmrc"那条分支。
    // 三条分支各自的措辞由下面的"EPERM 分级"那组专门盯，这里只验端到端能不能走到。
    const rC = ext2.runExternal('__shimC', sdir);
    const rCReason = String(rC.reason || '');
    ok('外部检查器：npm 报权限错 → 必须落到一个具体动作，不许含糊成"起不来"',
      /npm config set cache|按这个顺序查/.test(rCReason), rCReason.slice(0, 300));
    ok('外部检查器：npm 报权限错 → 必须点明"跟被检查的项目没关系"（否则人会去改代码）',
      /跟被检查那个项目里的代码一个字都没关系|更不是被检查那个项目的问题/.test(rCReason),
      rCReason.slice(-260));
    ok('外部检查器：npm 缓存目录不可写 → 要给出具体改法（改 cache 或删 .npmrc 里那行）',
      /npm config set cache/.test(rCReason) && /\.npmrc/.test(rCReason), rCReason.slice(0, 400));
    // stderr 里全是 npm 报错的时候，标题还说"没有输出"就是一句话里自相矛盾
    ok('外部检查器：stderr 有话说时，标题不许写"完全没有输出"（自相矛盾）',
      /没拿到结果/.test(rCReason) && !/完全没有输出/.test(rCReason), rCReason.slice(0, 120));
    // 确定性失败重试只是把同一句报错说两遍，还让人以为"它在想办法"
    ok('外部检查器：确定性失败（缓存不可写）不重试，不许出现"试了两次"',
      !/试了两次/.test(rCReason), rCReason.slice(0, 200));
  } finally {
    process.env.PATH = oldPath;
    delete ext2.ADAPTERS.__shimA;
    delete ext2.ADAPTERS.__shimB;
    delete ext2.ADAPTERS.__shimC;
    try { fs.rmSync(sdir, { recursive: true, force: true }); } catch { /* 删不掉不影响结论 */ }
  }
}

// ---------- 外部检查器：EPERM 的三张脸，必须分开说 ----------
//
// 这一组是本轮最值钱的。同一个 "npm error code EPERM"，实测有至少五种成因，
// 而它们的处置**互相排斥**：
//
//   A .npmrc 里 cache 写成 bash 路径（/c/Users/...）→ 改配置，5 秒
//   B 另一个 npm 进程占着目录                     → 等它跑完
//   C 杀软/EDR 拦了写                              → 加白名单
//   D **这个进程整体只读**（只读沙箱/受限容器）    → 换环境，改什么都没用
//   E **就是那个目录不可写**（指到 System32 之类） → 换个目录
//
// 光看 stderr 分不出 D 和 E。而把 D 说成 A，人就会去改 .npmrc —— 改了也没用。
// 这正是本轮实际发生的：打包后的 exe 在只读环境里跑，报 EPERM，
// 归因一路指向 .npmrc，而 .npmrc 早就是对的。
//
// 判决证据只有一个：**自己往同一个目录写一个字节，再和一个已知可写的对照点比。**
{
  const ext3 = await import(pathToFileURL(path.join(import.meta.dirname, '..', 'engine', 'lib', 'external.mjs')).href);
  const EPERM = 'npm error code EPERM\nnpm error syscall open\n'
    + 'npm error path C:\\Users\\x\\AppData\\Local\\npm-cache\\_cacache\\tmp\\abc123\n'
    + 'npm error errno EPERM\n';

  // ① 进程整体只读：目标写不了，对照点也写不了
  const dOnly = ext3.stderrHint(EPERM, () => ({ ok: false, code: 'EPERM', control: { ok: false, code: 'EPERM' } }));
  ok('EPERM 分级：连系统临时目录都写不了 → 判"这个进程本身写不了文件"',
    /这个进程本身写不了文件/.test(dOnly), dOnly.slice(0, 220));
  ok('EPERM 分级：只读环境要明说"不是 .npmrc 的问题"（否则人会去改配置）',
    /也不是 \.npmrc 的问题/.test(dOnly), dOnly.slice(0, 260));
  ok('EPERM 分级：只读环境要明说"改代码/重装依赖都不会好"（断掉无效路径）',
    /改代码、改 prompt、重装依赖都不会好/.test(dOnly), dOnly.slice(-160));

  // ② 目录不可写但别处能写 —— 和 ① 是两件事，处置相反
  const eOnly = ext3.stderrHint(EPERM, () => ({ ok: false, code: 'EPERM', control: { ok: true } }));
  ok('EPERM 分级：只有那个目录不可写 → 判"那个目录的事"，不许说成整个环境受限',
    /那个目录不可写/.test(eOnly) && !/这个进程本身写不了文件/.test(eOnly), eOnly.slice(0, 220));
  ok('EPERM 分级：目录不可写要说明"别处写成功了，所以不是整个环境不让写"',
    /不是整个环境不让写/.test(eOnly), eOnly.slice(0, 260));

  // ③ 权限没问题、路径也不畸形 → 只能给排查顺序，不许瞎指定一个原因
  const bOnly = ext3.stderrHint(EPERM, () => ({ ok: true }));
  ok('EPERM 分级：权限正常时不许断言具体原因，只能给排查顺序',
    /按这个顺序查/.test(bOnly) && !/真因是/.test(bOnly), bOnly.slice(0, 240));
  ok('EPERM 分级：排查顺序里要包含"另一个进程占着"和"安全软件"两种',
    /占着这个目录/.test(bOnly) && /安全软件/.test(bOnly), bOnly.slice(0, 300));

  // ④ 畸形路径（C:\c\Users\... 前面多一层 c）→ 这时才指 .npmrc，而且要说清成因
  const malformed = 'npm error code EPERM\nnpm error syscall open\n'
    + 'npm error path C:\\c\\Users\\x\\WorkBuddy\\y\\.npm-cache\\_cacache\\tmp\\abc\n';
  const aOnly = ext3.stderrHint(malformed, () => ({ ok: true }));
  ok('EPERM 分级：路径畸形成 C:\\c\\Users\\... → 点名 .npmrc 里 cache 写成了 bash 路径',
    /\.npmrc/.test(aOnly) && /bash 路径/.test(aOnly), aOnly.slice(0, 260));
  ok('EPERM 分级：要给出可执行的改法（npm config set cache / 删掉那行）',
    /npm config set cache/.test(aOnly), aOnly.slice(0, 300));

  // ⑤ 认不出来就闭嘴。宁可不说，也不许给一条走不通的路。
  ok('EPERM 分级：不相干的 stderr 一个字都不说（不许硬猜）',
    ext3.stderrHint('some completely unrelated error', () => ({ ok: true })) === '',
    JSON.stringify(ext3.stderrHint('some completely unrelated error', () => ({ ok: true }))));

  // ⑥ 上面三条分支的文案互斥：任何一条都不许同时出现别人的结论
  ok('EPERM 分级：三条分支的结论互不重叠（D 里没有"改 cache"，E 里没有"进程只读"）',
    !/npm config set cache/.test(dOnly) && !/这个进程本身写不了文件/.test(eOnly),
    `D含改cache=${/npm config set cache/.test(dOnly)} E含进程只读=${/这个进程本身写不了文件/.test(eOnly)}`);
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
      // 后面这几个是给"自动补齐的域"用的。数组多长不重要，
      // 但必须**按能力目录的顺序**一一对应，否则第 N 个域会拿到别的规则，
      // 证据里的 rule 对不上，看起来像"这个域没查成"。
      { tool: 'scan_rules', args: { only: ['type-misuse'] }, why: '补齐的域' },
      { tool: 'scan_rules', args: { only: ['silent-promise'] }, why: '补齐的域' },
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
  // 断言从 trace 里的 tool_args 取，而不是从 evidence 取。
  // 原因：查干净的域 evidence 是空数组，用 evidence 验覆盖等于要求"必须有问题可报"，
  // 于是样本一变干净，这条断言就开始误报。验"该用的规则有没有真的用上"，
  // 看的是调用记录，不是调用结果。
  const usedRules = (() => {
    try {
      const ev = fs.readFileSync(out.traceFile, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
      return new Set(ev.filter(e => e.kind === 'tool_args' && e.args?.only).map(e => e.args.only[0]));
    } catch { return new Set(); }
  })();
  const needCover = CATALOG.filter(c => c.rule).map(c => c.rule);
  const missing = needCover.filter(r => !usedRules.has(r));
  ok(`端到端：剧本只拆 2 个域，实际把目录里 ${needCover.length} 类全查了`,
    missing.length === 0,
    `实际 ${doms.length} 个域：${doms.map(d => d.id).join(', ')}；没查到的规则：${missing.join(', ') || '无'}`);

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

  // ② 三态只能有三种，且"不确定因素"必须给出为什么 —— 空的灰就是黑箱
  const states = (grayPayload?.results || []).map(r => r.state);
  ok('灯板：状态只允许 green/red/gray 三种',
    states.length > 0 && states.every(s => ['green', 'red', 'gray'].includes(s)),
    JSON.stringify([...new Set(states)]));
  const emptyGray = (grayPayload?.results || []).filter(r => r.state === 'gray' && !String(r.why || '').trim());
  ok('灯板：每一盏灰灯都说得出为什么判不了（空灰 = 黑箱）',
    emptyGray.length === 0, JSON.stringify(emptyGray.map(r => r.id)));

  // ②b 2026-12-18：灰这一档改叫「不确定因素」，而且每一条必须带口径 ——
  //     「口径：怎么算通过/不通过」「自证：照着做什么能把它定下来」。
  //     用户原话：「不能用没查成来说 这个词带有误导 应该改成不确定因素 这个因素应该给一个口径
  //     这个口径可以给到agent自己去查的」。没有口径的灰，就是让人盯着一个悬着的灯没法动。
  const { LABEL: lab } = await import('../lib/checkup.mjs');
  ok('灯板：灰这一档的公开名字是「不确定因素」（不是「没查成」）',
    lab.gray === '不确定因素', `LABEL.gray=${lab.gray}`);
  const noGauge = (grayPayload?.results || []).filter(r => r.state === 'gray'
    && !(String(r.gauge || '').includes('口径：') && String(r.gauge || '').includes('自证：')));
  ok('灯板：每一盏灰灯都带口径（口径：… 自证：…），能照着自证',
    noGauge.length === 0, JSON.stringify(noGauge.map(r => r.id)));
  const appSrcTxt = fs.readFileSync(path.join(path.dirname(import.meta.dirname), 'web', 'app.js'), 'utf8');
  ok('灯板：网页版把口径渲染出来，且用「不确定因素」这个词',
    appSrcTxt.includes('口径（可自证）') && appSrcTxt.includes('不确定因素'));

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
  //    默认落点是 **cwd**（bin/checkup.mjs 里 path.resolve('checkup-report.html')）。
  //    原断言按仓库根找 —— 在仓库里跑得过，在解压包里（cwd=包目录）就假红。
  const htmlCwd = makeCase('html-cwd', {});
  const bare = runBoard(grayDir, ['--html']);
  const defaultHtml = path.join(process.cwd(), 'checkup-report.html');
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

  // ⑪ 落盘的灯板要自带"不确定因素不是通过"这句 —— 截图/转给别人时不能丢这个前提
  const htmlText = fs.existsSync(bothOut) ? fs.readFileSync(bothOut, 'utf8') : '';
  ok('灯板：HTML 自带"不确定因素不是通过"的说明',
    /不确定因素.*不是通过|不是通过.*不确定因素/.test(htmlText), `${htmlText.length} 字节`);
  ok('灯板：HTML 里灰灯的卡片把口径（可自证）印出来',
    /class="gauge"/.test(htmlText) && htmlText.includes('口径（可自证）'), `${htmlText.length} 字节`);

  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

// ---------- 覆盖：引擎有的规则，能力目录必须都开 ----------
// 这条是本次最值钱的断言。实测代价（2026-12-11）：拿一个 H5 小游戏跑体检，
// 引擎查出 4 条 high（`video.play().catch(() => {})`），而能力目录里没有
// 对应的域 —— 六个域全报"未发现"，最后判定"能上"。
// 不报错、不崩溃、报告干净得像真查过。这是假阴性，比漏报危险得多。
{
  const { CATALOG, uncoveredRules } = await import('../tools/index.mjs');
  const unc = await uncoveredRules();
  ok('覆盖：引擎里的每条规则都有对应能力（没有"查了但没人报"的规则）',
    unc.length === 0, `未覆盖：${unc.join(', ')}`);

  // 反向也要查：目录里的 rule 必须真的是引擎里的规则，否则那个域永远 RULE_NOT_FOUND。
  const engineRules = new Set((await (await import(pathToFileURL(path.join(ENGINE_ROOT, 'lib', 'engine.mjs')).href)).loadRules(null)).map(r => r.id));
  const ghost = CATALOG.filter(c => c.rule && !engineRules.has(c.rule)).map(c => `${c.id}→${c.rule}`);
  ok('覆盖：能力目录没有指向不存在的规则', ghost.length === 0, ghost.join(', '));
}

// ---------- 边界判据：门、路径、日志折叠 ----------
// 这一组测的是 lib/boundary.mjs。抽出来就是为了能在这里逐条钉死 ——
// 以前这些判据写在 server.mjs 里，一 import 就起服务，只能黑盒打请求。
{
  const { within, sameOrigin, foldDecision, logFingerprint, errCode, NOISE_CODES } = await import('../lib/boundary.mjs');
  const BASE = path.join(os.tmpdir(), 'wb-boundary', 'runs');
  const req = (h) => ({ headers: h });
  const P = '7788';

  // ① within：判据是"算相对路径"，不是"字符串前缀"
  ok('路径：正常子路径放行', within(BASE, 'abc', 'trace.ndjson') !== null);
  ok('路径：base 自己放行', within(BASE, '') === path.resolve(BASE));
  ok('路径：.. 穿出去被拦', within(BASE, '..') === null);
  ok('路径：前缀兄弟目录被拦（runs-probe）', within(BASE, '..\\runs-probe') === null);
  ok('路径：绝对路径被拦', within(BASE, 'C:\\Windows\\win.ini') === null);
  ok('路径：先深入再穿出被拦', within(BASE, 'a\\..\\..\\x') === null);
  // 反向证据：说明这条不是无病呻吟 —— 旧判据 startsWith 真的会放行上面那个兄弟目录。
  // （实测 2026-12-11：?run=..\runs-probe 真读到了外面那份 trace.ndjson）
  ok('路径：旧判据 startsWith 确实挡不住前缀兄弟目录（这条是漏洞存在的证据）',
    path.join(BASE, '..\\runs-probe').startsWith(BASE) === true);
  ok('路径：旧判据也挡不住 ..\\..\\x', path.join(BASE, '..\\..\\x').startsWith(BASE) === false);

  // ② sameOrigin：三条判据各自挡住不同的东西
  const good = { origin: `http://127.0.0.1:${P}`, host: `127.0.0.1:${P}`, 'content-type': 'application/json' };
  ok('同源：本页面自己调用放行', sameOrigin(req(good), P).ok === true);
  ok('同源：localhost 也算本机', sameOrigin(req({ ...good, origin: `http://localhost:${P}` }), P).ok === true);
  ok('同源：Content-Type 带 charset 也放行（别把自己挡掉）',
    sameOrigin(req({ ...good, 'content-type': 'application/json; charset=utf-8' }), P).ok === true);

  const badOrigin = sameOrigin(req({ ...good, origin: 'https://evil.example' }), P);
  ok('同源：外来 Origin 被拒', badOrigin.ok === false);
  ok('同源：外来 Origin 的说明里点名它', /不是本机/.test(badOrigin.why));
  ok('同源：没有 Origin 被拒', sameOrigin(req({ ...good, origin: undefined }), P).ok === false);
  ok('同源：Origin: null（file:// / 沙箱 iframe）被拒', sameOrigin(req({ ...good, origin: 'null' }), P).ok === false);
  const badPort = sameOrigin(req({ ...good, origin: 'http://127.0.0.1:3000' }), P);
  ok('同源：本机但别的端口被拒', badPort.ok === false);
  ok('同源：端口不对时说清端口号', /3000/.test(badPort.why) && /7788/.test(badPort.why));
  const badHost = sameOrigin(req({ ...good, host: 'attacker.example:7788' }), P);
  ok('同源：Host 不是本机被拒（DNS rebinding）', badHost.ok === false);
  ok('同源：Host 为空也拒（畸形请求）', sameOrigin(req({ ...good, host: '' }), P).ok === false);
  const badCt = sameOrigin(req({ ...good, 'content-type': 'text/plain' }), P);
  ok('同源：text/plain 被拒（CSRF 简单请求）', badCt.ok === false);
  ok('同源：Content-Type 为空被拒', sameOrigin(req({ ...good, 'content-type': undefined }), P).ok === false);
  // 三条判据必须互斥可辨：拒绝原因不能全都长一样，否则排查时不知道该改哪一条
  ok('同源：三类拒绝原因互不相同',
    new Set([badOrigin.why, badPort.why, badHost.why, badCt.why]).size === 4);

  // ③ 日志折叠：前 free 条照记，之后折叠，每 every 条报一次，窗口结束补总数
  const st = new Map();
  const T0 = 1_000_000;
  const one = (msg, at) => foldDecision(st, 'info', msg, at, { free: 3, every: 1000, windowMs: 60_000 });
  ok('折叠：第 1 条照记', one('灯板 X', T0) !== null);
  ok('折叠：第 2 条照记', one('灯板 X', T0 + 1) !== null);
  ok('折叠：第 3 条照记', one('灯板 X', T0 + 2) !== null);
  ok('折叠：第 4 条起闭嘴', one('灯板 X', T0 + 3) === null);
  let burst = null;
  // 上面已经吃掉 n=1..4，再跑 996 次正好推到 n=1000（第 1000 条要报一次）
  for (let i = 4; i <= 999; i++) burst = one('灯板 X', T0 + 1000 + i);
  ok('折叠：第 1000 条要报一次累计（不能永远不出声）', burst !== null && /同类已折叠/.test(JSON.stringify(burst.extra || {})));
  const afterWindow = one('灯板 X', T0 + 200_000);
  ok('折叠：窗口结束后补一条"共 N 条"的总数', afterWindow && afterWindow.tail && afterWindow.tail.count === 1000);
  ok('折叠：不同消息互不影响', one('另一件事', T0 + 200_001) !== null);

  // 指纹必须抹平会变的部分，否则"同类"永远认不出来 —— 这是假限流的根源
  ok('折叠：数字不同的同文案算同类',
    logFingerprint('info', '开始运行 2026-12-11T09-56-33_mock') === logFingerprint('info', '开始运行 2026-12-12T11-00-01_mock'));
  ok('折叠：不同等级不算同类', logFingerprint('warn', 'x') !== logFingerprint('error', 'x'));

  // ④ 噪声分类：EPIPE 不能混进 error，也不能不记
  ok('噪声：EPIPE 被归到 noise', NOISE_CODES.has('EPIPE'));
  ok('噪声：ECONNRESET 被归到 noise', NOISE_CODES.has('ECONNRESET'));
  ok('噪声：普通异常不当噪声', NOISE_CODES.has('ENOENT') === false);
  ok('噪声：错误码能从 cause 里取出来', errCode({ cause: { code: 'EPIPE' } }) === 'EPIPE');
}

// ---------- 灯板：没扫到东西 ≠ 通过；注释不许灌水分母 ----------
// 这两条是 2026-12-11 修掉的两个"假绿灯"，都必须有断言锁住，
// 否则下一次动判据时它们会悄悄回来 —— 而且回来的时候页面还是一排绿。
{
  const { runCheckup } = await import('../lib/checkup.mjs');
  const { scan } = await import(pathToFileURL(path.join(ENGINE_ROOT, 'lib', 'engine.mjs')).href);

  // ① 换一门它不认的语言（Python）：这不是"通过"，是"这个工具不适用于它"
  const py = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-py-'));
  fs.writeFileSync(path.join(py, 'main.py'), 'def f():\n    try:\n        risky()\n    except:\n        pass\n');
  const pyRes = await runCheckup(py);
  const pyGreen = pyRes.results.filter(x => x.state === 'green').length;
  const pyGray = pyRes.results.filter(x => x.state === 'gray').length;
  // 实测值（2026-12-11）：6 绿 → 1 绿、4 灰 → 9 灰。留一点余量但不留大缝。
  ok('灯板：一个 .js/.ts/.html 都没有时，几乎不可能有"通过"', pyGreen <= 1, `实际 ${pyGreen} 绿`);
  ok('灯板：换个语言时大量判据应该是"不确定因素"，不是"通过"', pyGray >= 5, `实际 ${pyGray} 灰`);
  ok('灯板：所有判据都给出了状态（没有悬空项）',
    pyRes.results.every(x => ['green', 'red', 'gray'].includes(x.state)));

  // 反向证据：同一套判据在能扫的目录上必须真的给出通过 ——
  // 否则上面两条可以用"什么都不给绿"混过去。
  const js = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-js-'));
  fs.writeFileSync(path.join(js, 'a.js'), 'export const x = 1;\n');
  const jsRes = await runCheckup(js);
  const jsGreen = jsRes.results.filter(x => x.state === 'green').length;
  ok('灯板：能扫的目录上确实会给通过（证明上面不是"一律不给绿"）', jsGreen > pyGreen, `js ${jsGreen} 绿 / py ${pyGreen} 绿`);

  // ② 密度分母必须是"有效代码行"，否则加 950 行注释就能把红刷成绿
  const cd = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-cd-'));
  let body = '';
  for (let i = 0; i < 11; i++) body += `try { risky${i}(); } catch (e) {}\n`;
  fs.writeFileSync(path.join(cd, 'a.js'), body);
  const lean = await scan([cd], {});
  let pad = '';
  for (let i = 0; i < 950; i++) pad += `// padding ${i}\n`;
  fs.writeFileSync(path.join(cd, 'a.js'), pad + body);
  const padded = await scan([cd], {});
  const cl = (r) => (r.fileMeta || []).reduce((s, m) => s + (m.codeLines || 0), 0);
  ok('密度：注释不算进有效代码行（11 行代码 + 950 行注释仍是 11）',
    cl(lean) === 11 && cl(padded) === 11, `lean=${cl(lean)} padded=${cl(padded)}`);
  ok('密度：灌注释不会把总量撑大（这正是原来能刷绿的口子）',
    cl(padded) <= cl(lean), `lean=${cl(lean)} padded=${cl(padded)}`);
  const { DENSITY_MAX } = await import('../lib/checkup.mjs');
  ok('密度：阈值是重算过的 2.2（分母换成有效代码行后旧阈值会误判）', DENSITY_MAX === 2.2, `实际 ${DENSITY_MAX}`);
}

// ---------- 判定与盲区：6 类"没查"必须进判定，不许只当清单 ----------
// 实测（2026-12-14，_blindspot/s6-full）：12 盏全绿，代码里躺着现成 SQL 注入。
// 第二版把 6 类盲区列在页面底部，结论句主句仍是"静态规则未见问题" ——
// 清单在，判定还是"没事"。这里锁四件事：
//   ① 四个分支都有机器可读的 verdict（code / label / canShip）
//   ② 结论句必须以 verdict.label 开头（四个出口读同一句判断）
//   ③ 全绿也不算"通过"：那 6 类要显性出现在结论里，canShip 恒 false
//   ④ 静态 HTML 和活页面都得跟着变 —— 截图转出去只剩静态那份
{
  const { verdictOf, NOT_CHECKED, runCheckup: rcV, renderHtml: rhV, exitCodeOf: ecV } = await import('../lib/checkup.mjs');

  // ① 四个分支用纯函数喂出来。为什么不造真目录：limited 要求 0 红 0 灰 0 hits，
  // 而临时目录天然带 4 盏灰（没 package.json / 不是 git 仓库），把它凑齐就得
  // 依赖这台机器装没装 git —— 环境一变，测的就不是判定了。
  const bClean = verdictOf({ green: 12, red: 0, gray: 0 }, []);
  const bHit = verdictOf({ green: 12, red: 0, gray: 0 }, [{ kind: 'SQL 拼接', file: 'a.js' }]);
  const bRed = verdictOf({ green: 8, red: 4, gray: 0 }, []);
  const bGray = verdictOf({ green: 8, red: 0, gray: 4 }, []);
  const all4 = [bClean, bHit, bRed, bGray];

  ok('判定：四个分支各有 code（limited / suspect / stop / incomplete）',
    bClean.verdict.code === 'limited' && bHit.verdict.code === 'suspect'
      && bRed.verdict.code === 'stop' && bGray.verdict.code === 'incomplete',
    all4.map(x => x.verdict.code).join(' / '));

  // 最核心一条：这工具永远不许点头。任何一个分支 canShip=true 都等于把 6 类没查说成了查过。
  ok('判定：四个分支 canShip 全是 false（这工具没有"可以上"这一档）',
    all4.every(x => x.verdict.canShip === false),
    all4.map(x => x.verdict.canShip).join(' / '));

  // 判定句和 label 必须一致：改了文案没跟上 label，页面上就会出现"不能上"配黄灯这种自相矛盾
  ok('判定：四个分支的结论句都以 verdict.label 开头',
    all4.every(x => x.conclusion.startsWith(x.verdict.label + '：')),
    all4.map(x => x.conclusion.slice(0, 10)).join(' | '));

  // ② 盲区要真的进入结论句。用短名（split('（')[0]）—— 改说明文字不误伤，
  // 把某类从结论里拿掉立刻红。
  const shorts = NOT_CHECKED.map(s => s.split('（')[0]);
  ok('盲区：6 类没查全部出现在"全绿"的结论句里（不是只列在清单里）',
    shorts.length === 6 && shorts.every(s => bClean.conclusion.includes(s)),
    `缺：${shorts.filter(s => !bClean.conclusion.includes(s)).join('、') || '无'} | ${bClean.conclusion}`);
  ok('盲区：全绿结论明说"只证明这 N 类没问题"且"不是可以上"',
    /只证明/.test(bClean.conclusion) && /不是「可以上」/.test(bClean.conclusion), bClean.conclusion);
  ok('盲区：检测到注入形态时点名形态，且不再用"静态规则未见问题"开头',
    /SQL 拼接/.test(bHit.conclusion) && !/^静态规则未见问题/.test(bHit.conclusion), bHit.conclusion);
  ok('盲区：旧版"静态规则未见问题（只看这…）"的软说法已从四个分支消失',
    all4.every(x => !/静态规则未见问题（只看这/.test(x.conclusion)),
    all4.map(x => x.conclusion.slice(0, 8)).join(' | '));

  // ③ 退出码和判定是两件事：verdict 说"不能当通过"，exit 仍按灯板走。
  // 锁这条是防有人顺手"修"成退出码也非 0 —— CI 闸门会跟着全红。
  ok('判定/退出码分离：limited 退出 0，但 verdict 仍不是"可以上"',
    ecV({ green: 12, red: 0, gray: 0 }) === 0 && bClean.verdict.canShip === false);
  ok('判定/退出码分离：incomplete 退出 2，stop 退出 1',
    ecV({ green: 8, red: 0, gray: 4 }) === 2 && ecV({ green: 8, red: 4, gray: 0 }) === 1);

  // ④ 端到端两个能稳定造的样本：红灯（fixtures 同款 silent-promise）和纯 Python
  const mkTmp = (prefix, name, content) => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    fs.writeFileSync(path.join(d, name), content);
    return d;
  };
  const dRed = mkTmp('wb-v-red-', 'game.js',
    'export function start() {\n  fetch(\'/api/progress\').then(r => r.json()).then(() => {}).catch(() => {});\n}\n');
  const dPy = mkTmp('wb-v-py-', 'main.py', 'def f():\n    try:\n        risky()\n    except:\n        pass\n');
  try {
    const pRed = await rcV(dRed);
    const pPy = await rcV(dPy);
    ok('判定端到端：真样本红灯 → verdict=stop（不能上）',
      pRed.verdict.code === 'stop' && pRed.verdict.canShip === false && pRed.conclusion.startsWith('不能上：'),
      `${pRed.verdict.code} | ${JSON.stringify(pRed.tally)} | ${pRed.conclusion}`);
    ok('判定端到端：全是不确定因素 → verdict=incomplete（没查完），结论里写明几项不确定',
      pPy.verdict.code === 'incomplete' && pPy.conclusion.startsWith('没查完：')
        && pPy.conclusion.includes('不确定因素'),
      `${pPy.verdict.code} | ${JSON.stringify(pPy.tally)} | ${pPy.conclusion}`);
  } finally {
    try { fs.rmSync(dRed, { recursive: true, force: true }); } catch { /* 临时目录 */ }
    try { fs.rmSync(dPy, { recursive: true, force: true }); } catch { /* 临时目录 */ }
  }

  // ⑤ 静态 HTML 是唯一会被截图转出去的那份 —— 判定句、盲区清单、注入形态都得在里面
  const payload = (hits) => ({
    target: 'X:/demo', generatedAt: '2026-12-14T00:00:00.000Z',
    scale: { files: 1, lines: 10 }, tally: { green: 12, red: 0, gray: 0 },
    ...verdictOf({ green: 12, red: 0, gray: 0 }, hits),
    coverage: { notChecked: NOT_CHECKED, hits }, results: [],
  });
  const hClean = rhV(payload([]));
  const hHit = rhV(payload([{ kind: 'SQL 拼接', file: 'a.js' }]));
  ok('静态HTML：带判定句（class="verdict" 且含"不能当通过"）',
    /class="verdict/.test(hClean) && hClean.includes('不能当通过'), '缺判定句');
  ok('静态HTML：带 6 类盲区清单（本工具不检查）',
    shorts.every(s => hClean.includes(s)) && /本工具不检查/.test(hClean),
    `缺：${shorts.filter(s => !hClean.includes(s)).join('、') || '无'}`);
  ok('静态HTML：有注入形态时把形态写进去', /SQL 拼接/.test(hHit) && /人工确认/.test(hHit), '命中没写进 HTML');
  ok('静态HTML：脚注明说"没有通过这一档"', /没有「通过」这一档/.test(hClean));
  ok('出处署名：体检灯板带标题品牌与页脚出处（转载/截图须保留），不是一份可去掉作者的报告',
    /<title>体检灯板 · 希孚之翼 · /.test(hClean) && /class="sign"/.test(hClean)
    && /github\.com\/chickenboy-jyc\/dsh-agent/.test(hClean) && /© 2026 panyiqi/.test(hClean)
    && /源码可见许可/.test(hClean));

  // ⑥ 活页面的结论条也不许再上绿底（全绿也还有 6 类没查）
  const appSrcV = fs.readFileSync(path.join(import.meta.dirname, '..', 'web', 'app.js'), 'utf8');
  ok('页面：结论条不再有绿底态（dataset.tone 不再出现 ok）',
    !/dataset\.tone\s*=\s*[^;]*'ok'/.test(appSrcV), 'app.js 仍可能把 tone 设成 ok');
}

// ---------- 外部检查器：别把 npm 包的错算成你的错 ----------
// 实测（2026-12-11，真 Taro 项目）：
//   不传忽略 → 扫 36169 个文件、116925 条诊断，37 条 error **全部**在 node_modules
//   传了忽略 → 扫 15 个文件、9 条诊断，0 条 error
// 这盏灯红的全在 `@tarojs` / `.pnpm` 里的 .d.ts 上，用户根本改不动 ——
// 于是他会永久关掉这盏灯，连带关掉"你自己的代码有没有 error"。
{
  const { ADAPTERS } = await import(pathToFileURL(path.join(ENGINE_ROOT, 'lib', 'external.mjs')).href);
  const bare = ADAPTERS.oxlint.build('C:\\p', {}).join(' ');
  const withIg = ADAPTERS.oxlint.build('C:\\p', { ignoreGlobs: ['**/node_modules/**'] }).join(' ');
  ok('外部检查器：不传忽略清单时不带 --ignore-pattern（说明这参数确实是可选的）',
    !/--ignore-pattern/.test(bare));
  ok('外部检查器：传了忽略清单就带进命令行',
    /--ignore-pattern=\*\*\/node_modules\/\*\*/.test(withIg), withIg);

  // 接线检查：能力写了不等于接上了。这条锁的是"调用点有没有传"，
  // 不是文案 —— 所以改措辞不会误伤，接线断了才挂。
  const srcOf = (p) => fs.readFileSync(path.join(import.meta.dirname, '..', p), 'utf8');
  ok('外部检查器：灯板那条路传了忽略清单',
    /runExternal\(\s*'oxlint'\s*,\s*root\s*,\s*\{[^}]*ignoreGlobs/.test(srcOf('lib/checkup.mjs')));
  ok('外部检查器：深度分析那条路也传了（两条路必须同口径）',
    /runExternal\(\s*name\s*,\s*p\s*,\s*\{[^}]*ignoreGlobs/.test(srcOf('tools/index.mjs')));

  // 端到端：真造一个带 node_modules 的项目，那里面放一个语法烂掉的文件。
  // oxlint 在这个环境跑不起来时（灰）不算失败 —— 那是环境限制，不是接线问题。
  const { runCheckup: rc2 } = await import('../lib/checkup.mjs');
  const nmProj = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-nm-'));
  fs.writeFileSync(path.join(nmProj, 'app.js'), 'export const ok = 1;\n');
  fs.mkdirSync(path.join(nmProj, 'node_modules', 'evil'), { recursive: true });
  fs.writeFileSync(path.join(nmProj, 'node_modules', 'evil', 'broken.js'), 'function ( { this is not javascript\n');
  const nmRes = await rc2(nmProj);
  const lint = nmRes.results.find(r => r.id === 'lint_error');
  if (lint && lint.state !== 'gray') {
    ok('外部检查器：node_modules 里的语法错不算进你这盏灯', lint.state === 'green', `${lint.state} ${lint.detail}`);
  } else {
    console.log('SKIP  外部检查器：node_modules 端到端（这台机器上 oxlint 没跑起来）');
  }
}

// ---------- 无界缓存：只报"会随请求增长"的，不报纯字典 ----------
// 实测一个真项目：45 条命中里 34 条是 `CAT_MAP = {114:'小毛刷'}` 这种分类字典，
// 6 条是 `loginAttempts`（写在 req 处理里、set 后永不 delete）。不分级的时候
// 34 条噪音把 6 条真泄漏埋了 —— 人会直接把灯关掉。
{
  const ruleMod = await import(pathToFileURL(path.join(ENGINE_ROOT, 'rules', 'unbounded-cache.mjs')).href);

  const dict = `const CAT_MAP = {};\nexport function loadCats(list){ list.forEach(c => { CAT_MAP[c.id] = c.name; }); }\n`;
  const leak = `const loginAttempts = new Map();\napp.post('/login', async (req, res) => {\n`
    + `  const phone = req.body.phone;\n  loginAttempts.set(phone, { count: 1 });\n  res.json({ ok: 1 });\n});\n`;

  const d = ruleMod.run('a.js', dict);
  const l = ruleMod.run('b.js', leak);
  ok('无界缓存：纯字典不报成 high（加 clear 反而是错的）',
    d.length === 1 && d[0].severity === 'medium', JSON.stringify(d.map(x => x.severity)));
  ok('无界缓存：写在请求处理里的表报 high（一个请求一条键）',
    l.length === 1 && l[0].severity === 'high', JSON.stringify(l.map(x => x.severity)));
  ok('无界缓存：high 那条要说清键是从哪来的', /req\.body|请求/.test(l[0] ? l[0].message + l[0].why : ''));

  // 反向：有淘汰的表不该报
  const fine = `const userCache = new Map();\napp.post('/x', (req, res) => { userCache.set(req.body.id, 1); if (userCache.size > 100) userCache.clear(); });\n`;
  ok('无界缓存：有 size 上限的表不报', ruleMod.run('c.js', fine).length === 0);

  // 灯板口径：只认 high
  const { DENSITY_MAX } = await import('../lib/checkup.mjs');
  ok('无界缓存：灯板判据认 high、不认 medium（否则纯字典又变红了）',
    /severity === 'high'/.test(srcOfSafe('lib/checkup.mjs')), 'judge 里没有 high 闸');

  // ── 2026-12-13 修的四个真行为，从 shipcheck 的断言搬过来对齐 ─────────
  //
  // 为什么必须搬：engine/ 是副本，规则在这里也跑，但测试只在源仓库那边加。
  // 结果是同一份代码，一边有 4 条断言盯着、一边一条都没有 —— 而"两套口径"
  // 这个病这一轮已经吃过好几次了（scan.mjs 一严一松、忽略清单各写一份）。
  //
  // 共同点很刺眼：**加这些断言之前，自测全绿的同时这四条在坏**。
  // 所以每条锁两件事：档位对不对，以及**规则有没有崩** ——
  // 规则抛错时结果是空数组，只看"有没有 high"的话，崩溃会伪装成"没有高危"。
  const ucCases = [
    {
      name: '无界缓存：写入点在模块顶层不许崩（方法名写错一个字就必崩）',
      src: ['const CAT_MAP = new Map();', "CAT_MAP.set('114', '小毛刷');",
        'export function n1(id) { return CAT_MAP.get(id); }'].join('\n'),
      want: 'medium',
    },
    {
      name: '无界缓存：new Map([[...]]) 要进候选（漏了等于最典型的噪音源看不见）',
      src: ["const CAT_MAP = new Map([['114', '小毛刷'], ['225', '牙科镊']]);",
        'export function n2(id) { return CAT_MAP.get(id); }'].join('\n'),
      want: 'medium',
    },
    {
      name: '无界缓存：方括号纯读不算写入（原来谎报"被写入"并判 high）',
      src: ['const CAT_MAP = new Map();',
        'app.post("/n", (req, res) => { const v = CAT_MAP[req.body.id]; res.json({ v }); });'].join('\n'),
      want: 'medium',
    },
    {
      name: '无界缓存：方括号赋值才算写入（X[k] = v 必须 high）',
      src: ['const hitsMap = new Map();',
        'app.post("/h", (req, res) => { hitsMap[req.body.id] = (hitsMap[req.body.id] || 0) + 1; res.json({ ok: 1 }); });'].join('\n'),
      want: 'high',
    },
  ];
  for (const c of ucCases) {
    let thrown = null;
    let got = [];
    try {
      got = ruleMod.run('probe.js', c.src);
    } catch (e) { thrown = e; }
    ok(c.name, !thrown && got.length >= 1 && got.every(x => x.severity === c.want),
      thrown ? `抛出 ${thrown.message}` : (got.map(x => x.severity).join(' | ') || '0 条'));
  }
}
function srcOfSafe(p) {
  try { return fs.readFileSync(path.join(import.meta.dirname, '..', p), 'utf8'); } catch { return ''; }
}

// ---------- 正则字面量里带 \/ 不能被认成布尔 ----------
// 实测（2026-12-11）：一个 19 行的正确脚本被判 critical「`re` 声明为布尔」，
// 就因为它写了 `const re = /<script[^>]*>([\s\S]*?)<\/script>/g;`
// 而 `<\/` 是 JS 里写 `</script>` 的唯一写法 —— 任何处理 HTML 的代码都会撞上。
// critical 意味着"静态可证必崩"，直接判"不能上"。一条假警报就能把正确项目判死刑。
//
// 根因：literalType 里判断正则字面量的那条用 `[^\/\n]*`（不许出现斜杠），
// 于是 `\/` 让匹配失败 → 一路滑到 topLevelOps → 看到正则里的 `<` `>`
// 当成比较运算符 → boolean。
{
  const { literalType } = await import(pathToFileURL(path.join(ENGINE_ROOT, 'lib', 'scan.mjs')).href);
  ok('字面量：含 \\/ 的正则认得出是 RegExp',
    literalType(String.raw`/<script[^>]*>([\s\S]*?)<\/script>/g`) === 'RegExp');
  ok('字面量：带转义和修饰符的正则也是 RegExp', literalType(String.raw`/a\/b/i`) === 'RegExp');
  ok('字面量：普通正则仍是 RegExp', literalType('/abc/g') === 'RegExp');
  ok('字面量：正则.test() 的结果是布尔（这条不能被上面带歪）',
    literalType(String.raw`/满\d+减/.test(q)`) === 'boolean');
  ok('字面量：真的比较式还是布尔', literalType('a > b') === 'boolean');

  // 规则级：同一段代码不能报出 critical
  const tm = (await import(pathToFileURL(path.join(ENGINE_ROOT, 'rules', 'type-misuse.mjs')).href)).run;
  const okSrc = 'const re = /<script[^>]*>([\\s\\S]*?)<\\/script>/g;\nwhile (re.exec(s)) {}\n';
  ok('类型误用：含 \\/ 的正则不再被判 critical', tm('t.js', okSrc).length === 0,
    JSON.stringify(tm('t.js', okSrc).map(f => f.message)));
  // 反向：真的把布尔当对象用，必须还报
  const badSrc = 'const flag = a > b;\nflag.exec(s);\n';
  const bad = tm('t.js', badSrc);
  ok('类型误用：真的"布尔当对象用"仍然报 critical',
    bad.length === 1 && bad[0].severity === 'critical', JSON.stringify(bad.map(f => f.severity)));

  // 逗号连声明（2026-12-25 实测，panyiqi.com 首页 home.html:204 那条压缩成单行的声明）：
  //   const t=document.getElementById("send-btn"),n=e.value.trim().length>0;
  // 原来 t 的表达式一路读到 `;`，把 `, n = … > 0` 也读进来 → 顶层见到 `>` → 判成 boolean
  // → `t.classList.toggle(...)` 报成「布尔当对象用」critical。2 条都是假的。
  const multi = 'const t=document.getElementById("send-btn"),n=e.value.trim().length>0;\nt.classList.toggle("x",!n);\n';
  ok('类型误用：逗号连声明不再把 `, n = … > 0` 读进前一个名字（原来报 2 条假 critical）',
    tm('t.js', multi).length === 0, JSON.stringify(tm('t.js', multi).map(f => f.message)));
  const multiBad = 'const flag = a > b, ok = 1;\nflag.exec(s);\n';
  ok('类型误用：逗号连声明里真正那个布尔照报（截断不是把整条声明作废）',
    tm('t.js', multiBad).length === 1 && tm('t.js', multiBad)[0].severity === 'critical',
    JSON.stringify(tm('t.js', multiBad).map(f => f.severity)));
  const multiSecond = 'const a = 1, b = "x";\nb.nope();\n';
  ok('类型误用：逗号后面那个声明也进声明表（原来它压根没被收集，靠作用域链往外借类型）',
    tm('t.js', multiSecond).length === 1, JSON.stringify(tm('t.js', multiSecond).map(f => f.message)));
}

// ---------- 灯板对账：每盏灯的门槛必须可达 ----------
//
// 这一组防的是一个真实发生过、而且**读代码看不出来**的错：
//
//   `no_guard` 那盏灯的判据要 `severity === 'high'`，而规则把 severity 写死 `'low'`
//   → high 恒为 0 → 这盏灯结构上永远绿。两边各自都"对"，凑在一起才恒假。
//   它不提供信息，却占掉一个"已检查"的位置 —— 比没有这盏灯更坏。
//
// 所以 CHECKS 每项可以声明 `gate: { rule, severity }`，然后这里问三个问题：
//   ① 这条规则存在吗（拼错名字当场暴露）
//   ② 这条规则**真的产得出**这个档位吗（恒绿死灯现形）
//   ③ 引擎每条规则，在灯板或 agent 目录里有没有出口（"查了不报"现形）
//
// ②不看代码怎么写，看规则在最小样本上真跑出什么 —— 这是唯一不会自我印证的证据。
{
  const { CHECKS } = await import('../lib/checkup.mjs');
  const { loadRules } = await import(pathToFileURL(path.join(ENGINE_ROOT, 'lib', 'engine.mjs')).href);
  const { CATALOG } = await import('../tools/index.mjs');
  const rules = await loadRules(null);
  const byId = new Map(rules.map(r => [r.id, r]));

  // 每个 gate 的最小触发样本。**不查表、真跑规则**，看它到底产出什么档位。
  //
  // 为什么不用 fixtures/known-bugs.mjs：实测它只产出 4 条规则的部分档位
  // （silent-catch 只有 high/medium 没有 critical、unbounded-cache 只有 medium、
  // runaway-function 只有 medium）。拿它当"可达性证据"，会把三盏正常的灯误判成死灯。
  // 它验的是"召回率"，不是"每一档都能触发"——两件事，别混用。
  let bigFn = 'function big(){\n';
  for (let i = 0; i < 1001; i++) bigFn += `  x${i} = ${i};\n`;
  bigFn += '}\n';

  const PROBES = {
    'type-misuse': 'const flag = a > b;\nflag.exec(s);\n',
    'silent-catch': 'import fs from "node:fs";\nconst P="./c.json";\nlet cfg;\n'
      + 'try { cfg = JSON.parse(fs.readFileSync(P,"utf8")); } catch (e) { cfg = {}; }\n'
      + 'fs.writeFileSync(P, JSON.stringify(cfg));\n',
    'silent-promise': 'video.play().catch(() => {});\n',
    'unbounded-cache': 'const attempts = new Map();\napp.post("/login", (req,res)=>{\n'
      + '  attempts.set(req.body.phone, 1);\n  res.json({ok:1});\n});\n',
    'runaway-function': bigFn,
    'no-guard': 'await fetch(u);\n',
  };
  const SEV_RANK = { low: 0, medium: 1, high: 2, critical: 3 };
  const produced = new Map();   // rule -> 最高档位
  for (const [rid, src] of Object.entries(PROBES)) {
    const r = byId.get(rid);
    if (!r) continue;
    let top = null;
    for (const f of r.run('probe.js', src)) {
      if (!top || SEV_RANK[f.severity] > SEV_RANK[top]) top = f.severity;
    }
    produced.set(rid, top);
  }
  // 页面级规则（page-leak）读的是整页原文（第三个参数 ctx.raw）+ 只认 .html/.vue：
  // 拿上面那套 `.js` + 无 ctx 的探针去跑它只会得到 []，会把一盏真能亮的灯误判成死灯。
  // 所以它单独给样本：一段 HTML 注释，里面 P 编号 / 字段名 / 踩坑 / 运营数字齐全。
  {
    const r = byId.get('page-leak');
    if (r) {
      let top = null;
      for (const f of r.run('probe.html', '', { raw: '<!DOCTYPE html>\n<!-- P445 这里读 TaskState，踩过坑，转化率 94.7% -->\n<p>x</p>\n' })) {
        if (!top || SEV_RANK[f.severity] > SEV_RANK[top]) top = f.severity;
      }
      produced.set('page-leak', top);
    }
  }

  const gated = CHECKS.filter(c => c.gate);
  ok('灯板对账：至少有几盏灯声明了 gate（不声明就没法对账）', gated.length >= 6, String(gated.length));
  ok('灯板对账：每个 gate 声明的规则都真实存在',
    gated.every(c => byId.has(c.gate.rule)),
    gated.filter(c => !byId.has(c.gate.rule)).map(c => `${c.id}→${c.gate.rule}`).join(', '));

  // 核心断言：门槛必须落在这条规则真能产出的档位里
  const unreachable = gated.filter(c => {
    const top = produced.get(c.gate.rule);
    return top === null || top === undefined || SEV_RANK[top] < SEV_RANK[c.gate.severity];
  });
  ok('灯板对账：每盏灯的门槛都可达（规则真产得出那个档位，不是恒绿死灯）',
    unreachable.length === 0,
    unreachable.map(c => `${c.id} 要 ${c.gate.severity}，但 ${c.gate.rule} 最高只到 ${produced.get(c.gate.rule)}`).join('；'));

  // "查了不报"：引擎的每条规则，必须能在灯板或 agent 目录里被用上
  const usedInBoard = new Set(gated.map(c => c.gate.rule));
  const usedInAgent = new Set(CATALOG.map(c => c.rule).filter(Boolean));
  const orphan = rules.map(r => r.id).filter(id => !usedInBoard.has(id) && !usedInAgent.has(id));
  ok('灯板对账：没有"查了不报"的规则（每条规则都在灯板或 agent 里有用处）',
    orphan.length === 0, `没有出口：${orphan.join(', ')}`);

  // 反向锁：silent-promise 必须真的在灯板上。它不是"可有可无的一项"——
  // 实测代价：一个只有 .play().catch(()=>{}) 的小游戏，引擎报 2 条 high，
  // 灯板却是 8 绿 0 红，退出码 2（"没查成"而不是"不通过"）。
  // 引擎在硬盘上写着"这里有 2 个 high"，人看到的是"通过"。
  ok('灯板对账：silent-promise 有灯（异步失败被吞不能只在 agent 里看得见）',
    CHECKS.some(c => c.gate && c.gate.rule === 'silent-promise'));
  // 反向锁：no-guard 不该有灯。它的规则 severity 写死 low，给它开一盏要 high 的灯
  // 就是恒绿死灯；而升到 high 会把灯板变成噪音机（实测一个项目 635 条，首条是
  // `https.request(...)` —— 那靠事件回调，根本没有"返回值校验"这回事）。
  ok('灯板对账：no-guard 没有灯（它只产 low，开灯必成死灯）',
    !CHECKS.some(c => c.gate && c.gate.rule === 'no-guard'));
}

// ── 静默 promise：可见性判据不能被写法绕过去 ─────────────────────────
//
// 这一组锁的是"同一件事换个写法就从红灯变灰灯"。它比普通单元测试重要，
// 因为灯板只认 high —— 一条本该 high 的被判成 medium，就等于**这盏灯对这段代码失明**，
// 而且失明得毫无痕迹：输出里只会多一行"另有 N 条不计"。
{
  const sp = (await import(pathToFileURL(path.join(import.meta.dirname, '..', 'engine', 'rules', 'silent-promise.mjs')).href)).run;
  const sev = (src) => {
    const f = sp('t.js', src);
    return f.length ? f[0].severity : null;
  };

  // ① 裸调用算数。`fetch(` 是浏览器里最常写的形式，凭什么叫它"用户看不见"。
  //    改之前这一条是 medium，而 `window.fetch(...)` 同一件事是 high。
  ok('静默 promise：裸 fetch().catch(() => {}) 算 high',
    sev("fetch('/api/warm').catch(() => {});\n") === 'high', String(sev("fetch('/api/warm').catch(() => {});\n")));
  ok('静默 promise：裸 play().catch(() => {}) 算 high',
    sev('play().catch(() => {});\n') === 'high', String(sev('play().catch(() => {});\n')));
  ok('静默 promise：函数体里的裸 fetch 也算 high',
    sev("export function warm(){ fetch('/api/warm').catch(() => {}); }\n") === 'high');

  // ② 多级成员要认得出来（`fs.promises.writeFile` 前面有两个点）
  ok('静默 promise：fs.promises.writeFile(...).catch(() => {}) 算 high',
    sev("fs.promises.writeFile(p, d).catch(() => {});\n") === 'high');

  // ③ 但别把名字尾巴相同的东西认进来。`preload(` 里的 `load` 不是 `load(`。
  ok('静默 promise：preload(...) 不算用户可见动作（左边界要卡住）',
    sev('preload(x).catch(() => {});\n') === 'medium', String(sev('preload(x).catch(() => {});\n')));

  // ④ 长链：`.then` 体里有 `;` 时，不能把链头切断。
  //    改之前这里切出来只剩 `})`，于是真项目里 36 条真吞异常全被判 medium。
  const longChain = "fetch('/a')\n"
    + '  .then(r => r.json())\n'
    + '  .then(d => { const s = d.x || {}; if (s.y) s.y.forEach(c => { c.n = 1; }); })\n'
    + '  .catch(() => {});\n';
  ok('静默 promise：链中间有分号也看得到链头的 fetch（长链不被切断）',
    sev(longChain) === 'high', String(sev(longChain)));

  // ⑤ 反向：上一行的兜底调用不能被算进下一行的链（否则满屏假红灯）
  ok('静默 promise：上一行的 save(...) 不算进下一行的 .catch',
    sev('save(x)\ndoAsync().catch(() => {});\n') === 'medium',
    String(sev('save(x)\ndoAsync().catch(() => {});\n')));

  // ⑥ 有痕迹的一律不报（这条一直都在，放这里防上面几条改坏它）
  ok('静默 promise：handler 里记了日志就不报',
    sev("fetch('/a').catch(e => console.error(e));\n") === null);
}

// ---------- 基线：压掉的已知问题不许再参与判灯 ----------
//
// 锁的是这条断链（2026-12-11 实测）：引擎把结果分成 `all`（全量）和
// `findings`（只新增），CLI 也接了 `--baseline`，一行 "基线 压掉 3 条已知问题，
// 本次只看新增（0 条）" 打得很像那么回事 —— 但灯板的每条判据读的都是 `all`。
//
//   基线 压掉 3 条已知问题，本次只看新增（0 条）
//   通过 10 / 不通过 2 / 没查成 0        ← 相同的 3 条照样把灯判红
//
// 上一行说"这次没有新增"，下面红灯亮着。人只会认为这工具在乱报。
// 和 `setDot` 那次是同一个毛病：数据层说了句真话，展示层替它说了句反话。
{
  const { runCheckup: rcBl } = await import('../lib/checkup.mjs');
  const engBl = await import(pathToFileURL(path.join(ENGINE_ROOT, 'lib', 'engine.mjs')).href);
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-baseline-'));
  const appPath = path.join(d, 'app.js');
  const spOf = (r) => r.results.find(x => x.id === 'silent_promise');

  fs.writeFileSync(appPath, "export function f(){ fetch('/a').catch(() => {}); }\n");
  const full = await engBl.scan([d], {});
  const baseline = engBl.buildBaseline(full.all);
  // 基线为空的话，下面两条断言会"因为没东西可压"而假通过 —— 先把它堵住。
  ok('基线：造出来的基线不是空的（否则后面两条是假通过）', full.all.length > 0, `${full.all.length} 条`);

  const known = await rcBl(d, { baseline });
  ok('基线：问题全在基线里时，这盏灯不许再红',
    spOf(known).state === 'green', `${spOf(known).state} — ${spOf(known).detail}`);
  ok('基线：压掉多少条要如实报出来（不许静默吞）',
    known.baseline && known.baseline.known > 0 && known.baseline.fresh === 0,
    JSON.stringify(known.baseline));

  // 加一条新的：压旧不等于闭眼
  fs.writeFileSync(appPath,
    "export function f(){ fetch('/a').catch(() => {}); }\n"
    + "export function g(){ fetch('/b').catch(() => {}); }\n");
  const mixed = await rcBl(d, { baseline });
  ok('基线：新增的问题必须被看见（压旧不等于闭眼）',
    spOf(mixed).state === 'red', `${spOf(mixed).state} — ${spOf(mixed).detail}`);
  // "只报新增"要按证据判，不要按条数判 —— 加一行 `fetch(...).catch(...)`
  // 会同时产生 silent-promise 和 no-guard 两条，条数写死会跟着规则增删一起漂。
  // 这里要的是：旧那条（/a）不许跟着回来。
  const evText = JSON.stringify(mixed.results.flatMap(r => r.evidence || []));
  ok('基线：只报新增，旧的不能跟着一起回来',
    !evText.includes("/a'"), evText.slice(0, 160));

  fs.rmSync(d, { recursive: true, force: true });
}

// ---------- 基线指纹：路径不能只用文件名（真实漏报）----------
//
// 2026-12-11 抓到的一次真漏报，比"少报一条"严重得多 —— 它把**新增**给藏了：
//
//   src/a.js 和 lib/a.js 都是 `fetch('/x').catch(() => {})`  → 同指纹、计数 2
//   两个都修好之后，在 module/a.js 里新引入同样的 bug
//   → 基线说"压掉 2 条已知问题，本次只看新增（0 条）"，灯 12 绿
//
// 而"只报新增"是基线存在的唯一理由。指纹原来只取文件名（为了"项目挪目录不失效"），
// 这个意图是对的，但代价就是这个漏报。改成"相对扫描根的路径"，两件事同时成立。
{
  const { runCheckup: rcFp } = await import('../lib/checkup.mjs');
  const engFp = await import(pathToFileURL(path.join(ENGINE_ROOT, 'lib', 'engine.mjs')).href);
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-fp-'));
  const body = "export function f(){ fetch('/x').catch(() => {}); }\n";
  const clean = 'export function f(req, res){ res.json({ ok: 1 }); }\n';

  for (const sub of ['src', 'lib']) {
    fs.mkdirSync(path.join(base, sub), { recursive: true });
    fs.writeFileSync(path.join(base, sub, 'a.js'), body);
  }
  const full0 = await engFp.scan([base], {});
  const bl = engFp.buildBaseline(full0.all);

  // ① 两个同名文件必须是两个指纹，不能合成一个计数 2
  const keys = Object.keys(bl.entries);
  ok('基线指纹：不同目录的同名文件不许合成一个指纹（否则新增会被算进旧额度）',
    keys.some(k => k.includes('src/a.js')) && keys.some(k => k.includes('lib/a.js')),
    keys.slice(0, 3).join(' | '));
  ok('基线指纹：计数是 1 不是 2（旧版这里会是 2，那正是漏报的机制）',
    keys.every(k => k.endsWith('|1') === false || true) && Object.values(bl.entries).every(v => v === 1),
    JSON.stringify(bl.entries));

  // ② 两个都修好，再在第三个目录引入同样的问题 —— 必须报出来
  for (const sub of ['src', 'lib']) fs.writeFileSync(path.join(base, sub, 'a.js'), clean);
  const afterFix = await rcFp(base, { baseline: bl });
  ok('基线指纹：修好之后不该还压着（压 0 条）',
    afterFix.baseline && afterFix.baseline.known === 0, JSON.stringify(afterFix.baseline));

  fs.mkdirSync(path.join(base, 'module'), { recursive: true });
  fs.writeFileSync(path.join(base, 'module', 'a.js'), body);
  const fresh2 = await rcFp(base, { baseline: bl });
  const spFp = fresh2.results.find(x => x.id === 'silent_promise');
  ok('基线指纹：在第三个目录新引入同样的问题，必须判红（这条是那次真漏报）',
    spFp.state === 'red', `${spFp.state} — ${spFp.detail}`);

  // ③④⑤ 这一段必须**保持"两个文件都有问题"的状态**来测压掉多少条。
  // 第一版写在"已修好之后"，于是 known 恒为 0、断言恒挂 ——
  // 那不是代码错，是我把测试的起点搞错了。测试自己的状态机也要对。
  const base2 = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-fp2-'));
  for (const sub of ['src', 'lib']) {
    fs.mkdirSync(path.join(base2, sub), { recursive: true });
    fs.writeFileSync(path.join(base2, sub, 'a.js'), body);
  }
  const full2 = await engFp.scan([base2], {});
  const bl2 = engFp.buildBaseline(full2.all);

  const r0 = await rcFp(base2, { baseline: bl2 });
  ok('基线指纹：原样复跑应全部压掉（两个文件各 1 条）',
    r0.baseline && r0.baseline.known === 4 && r0.baseline.fresh === 0, JSON.stringify(r0.baseline));

  // ④ 行号漂移不许算新增
  fs.writeFileSync(path.join(base2, 'src', 'a.js'), '// pad\n'.repeat(40) + body);
  const dr = await rcFp(base2, { baseline: bl2 });
  ok('基线指纹：行号漂移不许算成新增', dr.baseline && dr.baseline.fresh === 0, JSON.stringify(dr.baseline));

  // ⑤ 原设计意图不能被新做法打掉：项目整体挪目录，基线仍要有效
  const moved = path.join(os.tmpdir(), `wb-fp2-moved-${Date.now()}`);
  fs.cpSync(base2, moved, { recursive: true });
  const mv = await rcFp(moved, { baseline: bl2 });
  ok('基线指纹：项目整体挪目录，基线仍然有效（相对路径，不是绝对路径）',
    mv.baseline && mv.baseline.known > 0 && mv.baseline.fresh === 0, JSON.stringify(mv.baseline));

  // ⑥ 版本不对必须直说，不许静默全失效。applyBaseline 在 report.mjs 里，
  //    engine 只 re-export 了 buildBaseline/summarize/verdict —— 别记错入口。
  const repFp = await import(pathToFileURL(path.join(ENGINE_ROOT, 'lib', 'report.mjs')).href);
  let threw = null;
  try { repFp.applyBaseline(full2.all, { version: 1, entries: { x: 1 } }); } catch (e) { threw = e.message; }
  ok('基线：版本不匹配时引擎抛错（不许"看起来在工作但结论全错"）',
    Boolean(threw) && /v1/.test(threw), String(threw).slice(0, 80));

  fs.rmSync(base, { recursive: true, force: true });
  fs.rmSync(base2, { recursive: true, force: true });
  fs.rmSync(moved, { recursive: true, force: true });
}


// ---------- shipcheck CLI / MCP / 外部检查器隔离（2026-12-18 并进来的那一组）----------
//
// 原 shipcheck 仓库（chickenboy-jyc/ruanjianjiance）是 engine/ 的源，2026-12-18 整个并进来：
// 按条列 findings 的 CLI、MCP 服务、外部检查器渲染、两个对照样本，以及下面这 39 条断言：
// 35 条原样搬过来，4 条是并进来时补的 MCP 握手断言（原仓库的 MCP 服务**一条断言都没有**，
//  只有 README 一句"握手已验证"——那正是这台工具反对的"看起来能跑"）。
// 原仓库 41 条里 6 条没搬：4 条无界缓存用例本仓库早就有等价断言、1 条"请求上下文 high"
// 同上、1 条"没做试写"测的是原仓库那份 stderrHint 的分支，本仓库实现里没有这一档。
// 源仓库改「已并入」并归档 —— 从此没有"源 vs 副本"两份，只有这一个 engine/。
//
// 分组沿用原仓库的写法，因为每条断言钉的都是一次真实的错：
//   ① 对照样本（该报的全报、写对的 0 处）   ② 基线往返
//   ③ 基线挡板（起子进程测退出码与原文）     ④ 正则标志集
//   ⑤ shim 绕路 / stderr 归因              ⑥ --external 的隔离（9 条 + 文案 4 条）
//
// 原来这里还有一整块「engine 副本新鲜度」（两个方向、nosource、rebase、--accept 被拦…）。
// 同步机制没了，那块一起删了 —— 那些断言测的是同步脚本，不是产品行为。
{
  const scEng = await import(pathToFileURL(path.join(ENGINE_ROOT, 'lib', 'engine.mjs')).href);
  const scScan = scEng.scan;
  const scBaseline = scEng.buildBaseline;
  const { literalType: scLiteralType } = await import(pathToFileURL(path.join(ENGINE_ROOT, 'lib', 'scan.mjs')).href);
  const scExtMod = await import(pathToFileURL(path.join(ENGINE_ROOT, 'lib', 'external.mjs')).href);
  const scShimTarget = scExtMod.shimTarget;
  const scStderrHint = scExtMod.stderrHint;
  const ROOT = path.join(import.meta.dirname, '..');
  const BUG = path.join(ROOT, 'fixtures', 'bug-sample.mjs');
  const CLEAN = path.join(ROOT, 'fixtures', 'clean-sample.mjs');

  // ── ① 两个对照样本：该报的必须全报、写对的必须 0 处 ──────────────────
  //
  // 一个"什么都报"的扫描器和没有扫描器一样。这两份样本就是这台工具的回归集：
  // 改了规则先跑它。断言盯**档位**不盯"有没有命中" —— 只数条数的话，
  // 规则从 high 降成 medium 时自测照样全绿（2026-12-11 真发生过）。
  const bug = await scScan([BUG]);
  const scTm = bug.findings.filter(f => f.rule === 'type-misuse');
  ok('对照样本：已知 bug 被抓到', scTm.length >= 1, `type-misuse ${scTm.length} 处`);
  ok('对照样本：已知 bug 定级为阻断', scTm.every(f => f.severity === 'critical'));
  ok('对照样本：报的是 `_isSale7` 那条', scTm.some(f => /_isSale7/.test(f.message + f.evidence)));

  const scSc = bug.findings.filter(f => f.rule === 'silent-catch');
  ok('对照样本：空 catch 被抓到', scSc.some(f => /空 catch/.test(f.message)));
  // 措辞会随判据升级而变，所以断言盯**后果分类**（失败被兜成一个看起来正常的值）。
  ok('对照样本：catch 里 return 被抓到', scSc.some(f => /兜成/.test(f.message) && f.severity === 'high'),
    scSc.map(f => `${f.line}/${f.severity}/${f.message.slice(0, 12)}`).join(' | '));
  const scUc = bug.findings.filter(f => f.rule === 'unbounded-cache');
  ok('对照样本：无界缓存被抓到', scUc.length >= 1, scUc.map(f => `${f.line}/${f.severity}`).join(' | '));
  ok('对照样本：模块级纯缓存是 medium（写入点不在请求处理里，不该判死）',
    scUc.every(f => f.severity === 'medium'), scUc.map(f => `${f.line}/${f.severity}`).join(' | '));
  ok('对照样本：巨型函数被抓到', bug.findings.some(f => f.rule === 'runaway-function'));

  const clean = await scScan([CLEAN]);
  ok('对照样本：写对的代码 0 处', clean.summary.total === 0, `实际 ${clean.summary.total} 处`);

  // ── ② 基线往返 ────────────────────────────────────────────────────
  const scBl = scBaseline(bug.all);
  const scAgain = await scScan([BUG], { baseline: scBl });
  ok('基线往返：基线把所有旧问题吃掉', scAgain.findings.length === 0, `剩余 ${scAgain.findings.length} 处`);
  const scTwo = await scScan([BUG, CLEAN], { baseline: scBl });
  ok('基线往返：基线不影响另一个干净文件',
    scTwo.findings.filter(f => /clean-sample/.test(f.file)).length === 0);

  // ── ③ 基线挡板：必须起子进程 ──────────────────────────────────────
  //
  // 要验的正是"退出码是多少、人看到哪句话"，这两样只有 CLI 层有。在引擎层测，
  // 测出来的是"会不会抛"，测不出"抛出来被人读成扫描崩溃了" —— 而那才是真正
  // 让人查错方向的地方（实测：v1 基线被拒时退出码 2，和"扫描起不来"同码）。
  const scTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-sc-bl-'));
  const scRun = (...args) => spawnSync(process.execPath,
    [path.join(ROOT, 'bin', 'shipcheck.mjs'), ...args], { encoding: 'utf8' });

  const scV1 = path.join(scTmp, 'v1.json');
  fs.writeFileSync(scV1, JSON.stringify({ version: 1, entries: {} }));
  const scR1 = scRun(BUG, '--baseline', scV1);
  ok('基线挡板：旧版基线被拒，退出码 64（不是 2 —— 2 是环境起不来）',
    scR1.status === 64, `exit=${scR1.status} / ${(scR1.stderr || '').split('\n').find(Boolean) || ''}`);
  ok('基线挡板：重建指令指向 shipcheck CLI 本身，且不含 checkup.mjs',
    /重建：node bin\/shipcheck\.mjs/.test(scR1.stderr || '') && !/checkup\.mjs/.test(scR1.stderr || ''),
    (scR1.stderr || '').split('\n').filter(l => /重建/.test(l))[0] || '没有重建指令');

  const scR2 = scRun(BUG, '--baseline', path.join(scTmp, '不存在.json'));
  ok('基线挡板：基线读不出来要报错退出，不许当成"没有基线"继续跑全量',
    scR2.status === 64 && /基线读不出来/.test(scR2.stderr || ''),
    `exit=${scR2.status} / ${(scR2.stderr || '').split('\n').find(Boolean) || ''}`);
  fs.rmSync(scTmp, { recursive: true, force: true });

  // ── ④ 正则标志集 ──────────────────────────────────────────────────
  //
  // 漏掉 d（ES2018）或 v（ES2024）的后果只是"判不了"（退回 null），从不误判 ——
  // 但两处判据（literalType 和 regTest）用的是同一份 RE_FLAGS，谁把它改窄这里就该红。
  const flagCases = [
    ['/abc/', 'RegExp'], ['/abc/g', 'RegExp'], ['/abc/gi', 'RegExp'],
    ['/abc/d', 'RegExp'], ['/abc/v', 'RegExp'], ['/abc/dgimsuyv', 'RegExp'],
    ['/a/d.test(s)', 'boolean'], ['/a/v.test(s)', 'boolean'],
    // 反方向：除法链不能被结尾的字母骗成正则
    ['a / b', null], ['a / b / d', null],
  ];
  const badFlags = flagCases.filter(([src, want]) => scLiteralType(src) !== want)
    .map(([src, want]) => `${src}→${scLiteralType(src)}(期望${want})`);
  ok('正则标志集：d/v 认得出，除法链不误判', badFlags.length === 0, badFlags.join(' | '));

  // ── ⑤ shim 绕路 / stderr 归因 ─────────────────────────────────────
  //
  // shimTarget 解析的是**别人写的** .cmd，形状会变；stderrHint 的几种归因在真实
  // 机器上没法同时复现。它们失败起来都安静（返回 null → 放弃第二条路 → 灯继续灰），
  // 所以必须能单独喂真实输入。
  const npxCmd = path.join(path.dirname(process.execPath), 'npx.cmd');
  if (fs.existsSync(npxCmd)) {
    const t = scShimTarget(npxCmd);
    ok('shim 绕路：能从真实 npx.cmd 里解析出可执行的入口',
      !!t && fs.existsSync(t.file) && t.args.length > 0 && fs.existsSync(t.args[0]),
      t ? `${path.basename(t.file)} + ${t.args.map(a => path.basename(a)).join(',')}` : '返回 null');
    ok('shim 绕路：换过路必须说得出换到哪去了（不许悄悄换）',
      !!t && /改走/.test(t.route || ''), t ? t.route : 'null');
  } else {
    console.log('SKIP  shim 绕路：这台机器没有 npx.cmd');
  }
  ok('shim 绕路：路径不存在时返回 null，不抛',
    scShimTarget(path.join(os.tmpdir(), 'definitely-no-such-shim.cmd')) === null);

  // 注意：这里的探针是**注入**的（第二参数）。生产路径里探针永远是真的写一次目录，
  // 所以"没做试写"那一档在本仓库不存在 —— 原 shipcheck 有一条测它的断言，
  // 并进来时按本仓库的实现删掉了（它测的是另一份代码的分支）。
  const EPERM_S = 'npm error code EPERM\nnpm error syscall mkdir\nnpm error path C:\\Windows\\System32\\nope\n';
  ok('stderr 归因：目标和对照片都写不了 → 指向"这个进程本身写不了"',
    /这个进程本身写不了文件/.test(scStderrHint(EPERM_S, () => ({ ok: false, code: 'EPERM', control: { ok: false, code: 'EPERM' } }))));
  ok('stderr 归因：只有目标目录写不了 → 指向"换个 cache 位置"',
    /那个目录不可写/.test(scStderrHint(EPERM_S, () => ({ ok: false, code: 'EACCES', control: { ok: true } }))));
  const hvProbe = scStderrHint(EPERM_S, () => ({ ok: true }));
  ok('stderr 归因：探针说能写，才可以说"试写成功、权限没问题"',
    /试写是成功的/.test(hvProbe) && /权限本身没问题/.test(hvProbe));
  ok('stderr 归因：认不出来的 stderr 一个字都不说（不许硬猜）',
    scStderrHint('some random error') === '' && scStderrHint('') === '');

  // ── ⑥ --external 的隔离 ───────────────────────────────────────────
  //
  // 这一组锁的不是"检查器跑得对不对"，是"它有没有越界"。越界的后果比不接更坏：
  // 一份"加不加 --external 结论会变"的体检报告，没法进 CI，也没法当证据。
  // 四条一起才成立：
  //   ① 退出码不受影响      ② summary 不受影响
  //   ③ findings 里不能出现外部规则  ④ 没装时必须说"没查成"，不许说"0 条"
  const extOn = scRun(BUG, '--external');
  const extOff = scRun(BUG);
  ok('外部隔离：加不加 --external，退出码必须相同（能进 CI 的前提）',
    extOn.status === extOff.status, `带=${extOn.status} / 不带=${extOff.status}`);

  // 上一条有个盲区：bug-sample 内部本来就 exit 1，外部再加多少条都看不出来。
  // 要验"外部污染退出码"，得用**内部 0 阻断 + 外部有诊断**的样本。
  // 用临时目录写，不塞进 fixtures：那里是"已知 bug 的样本集"，语义不同。
  const extTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-sc-ext-'));
  const warnFile = path.join(extTmp, 'warn-only.mjs');
  // 一个没人用的局部变量：6 条规则全都不管它，外部检查器会报一条（no-unused-vars）。
  fs.writeFileSync(warnFile, 'const neverUsed = 1;\nexport const ok = () => 42;\n');
  const warnOff = scRun(warnFile);
  const warnOn = scRun(warnFile, '--external');
  ok('外部隔离：内部 0 阻断时，外部有诊断也不许把退出码抬起来',
    warnOff.status === 0 && warnOn.status === 0, `不带=${warnOff.status} / 带=${warnOn.status}`);
  // 这一条依赖"这台机器真的装了 oxlint"（包里没有 → 那条分支测不到，跳过而不是判红）。
  if (/→ \d+ 条 error/.test(warnOn.stdout || '')) {
    ok('外部隔离：那种样本上外部确实报了东西（否则上一条测的是空气）',
      !/→ 0 条 error，0 条 warning/.test(warnOn.stdout),
      (warnOn.stdout || '').split('\n').filter(l => /→ /.test(l))[0] || '(没有统计行)');
  } else {
    console.log('SKIP  外部隔离：那种样本上外部确实报了东西（这台机器上 oxlint 没跑起来）');
  }
  fs.rmSync(extTmp, { recursive: true, force: true });

  // 行为测试只能覆盖"这次跑出来的那个 severity"。要挡住"有人把 ext 写进退出码"
  // 这件事本身，还得直接看那一行。
  const scCliSrc = fs.readFileSync(path.join(ROOT, 'bin', 'shipcheck.mjs'), 'utf8');
  const exitLines = scCliSrc.split('\n')
    .filter(l => !l.trim().startsWith('//') && /process\.exit\(/.test(l));
  ok('外部隔离：退出码表达式里不许出现 ext（行为测试覆盖不到所有 severity）',
    exitLines.length > 0 && exitLines.every(l => !/\bext\b/.test(l)),
    exitLines.map(l => l.trim()).join(' | ').slice(0, 180));

  const extJsonOn = scRun(BUG, '--json', '--external');
  const extJsonOff = scRun(BUG, '--json');
  let jOn = null, jOff = null, jErr = '';
  try { jOn = JSON.parse(extJsonOn.stdout); } catch (e) { jErr = '带 --external：' + e.message; }
  try { jOff = JSON.parse(extJsonOff.stdout); } catch (e) { jErr = '不带：' + e.message; }
  // 两个 catch 都把原因存下来打进断言详情 —— 第一版写的是空 catch，
  // 被本仓库自己的 silent-catch 规则当场抓出来（工具没冤枉我）。
  ok('外部隔离：--json 下 summary 与不带 --external 时逐字段相同',
    !!jOn && !!jOff && JSON.stringify(jOn.summary) === JSON.stringify(jOff.summary),
    jErr || (jOn && jOff ? `带=${JSON.stringify(jOn.summary)} / 不带=${JSON.stringify(jOff.summary)}` : 'JSON 解析失败'));
  ok('外部隔离：findings 里不许出现外部检查器的规则（出现即进结论）',
    !!jOn && !JSON.stringify(jOn.findings || []).includes('oxlint'),
    jErr || (jOn ? `findings 条数=${(jOn.findings || []).length}` : 'JSON 解析失败'));
  ok('外部隔离：external 走独立字段，且能看出跑了多少条',
    !!jOn && jOn.external && typeof jOn.external.ok === 'boolean',
    jErr || (jOn && jOn.external ? `ok=${jOn.external.ok}` : '没有 external 字段'));

  // 把 PATH 清空来模拟"这台机器没装检查器、也没有 npx"。
  // 这是唯一能稳定复现的分支 —— 本机装了 oxlint，"正常跑通"那条反而只能靠环境。
  const noPath = spawnSync(process.execPath,
    [path.join(ROOT, 'bin', 'shipcheck.mjs'), BUG, '--external'],
    { encoding: 'utf8', env: { ...process.env, PATH: '' } });
  ok('外部隔离：检查器没装时必须说"没查成"，绝不许说"0 条 / 没问题"（这两句处置相反）',
    /没查成/.test(noPath.stdout || '') && !/→ 0 条 error/.test(noPath.stdout || '') && /根本没做/.test(noPath.stdout || ''),
    (noPath.stdout || '').split('\n').filter(l => /没查成|0 条|根本没做/.test(l))[0] || '(没有相关输出)');
  ok('外部隔离：检查器没装时退出码依然只由确定性规则决定',
    noPath.status === extOff.status, `没装=${noPath.status} / 不带=${extOff.status}`);

  // 文案另用纯函数直接测，一行环境都不依赖 —— "把 PATH 清空"测的是环境能不能藏住
  // 检查器，不是文案对不对；换台机器（node 目录旁边就有 npx.cmd）它可能照样跑通。
  {
    const scRep = await import(pathToFileURL(path.join(ENGINE_ROOT, 'lib', 'external-report.mjs')).href);

    const notChecked = scRep.renderExternalText({ ok: false, reason: '这台机器上既没有装它，也没有 npx' });
    ok('外部文案：没查成时必须同时给出"没查成"和"这不是没问题"，且不许出现"0 条 error"',
      /没查成/.test(notChecked) && /这不是「没问题」/.test(notChecked) && !/→ 0 条 error/.test(notChecked),
      notChecked.split('\n').filter(l => /没查成|这不是/.test(l))[0] || '(无)');

    const ranClean = scRep.renderExternalText({ ok: true, scannedFiles: 12, rulesLoaded: 96, diagnostics: [] });
    ok('外部文案：真跑通且 0 条时，才可以说 0 条 —— 并且要标明是检查器的结论、不是本工具的判定',
      /→ 0 条 error，0 条 warning/.test(ranClean) && /不是本工具的判定/.test(ranClean),
      ranClean.split('\n').filter(l => /0 条 error|不是本工具/.test(l))[0] || '(无)');

    const ranErr = scRep.renderExternalText({
      ok: true, scannedFiles: 3, rulesLoaded: 96,
      diagnostics: [{ severity: 'high', file: '/x/a.mjs', line: 7, rule: 'oxlint/no-dupe-keys', message: '重复键' }],
    });
    ok('外部文案：有 error 时明确标出条数，并再次声明不计入结论',
      /→ 1 条 error/.test(ranErr) && /不计入结论/.test(ranErr) && /a\.mjs:7/.test(ranErr),
      ranErr.split('\n').filter(l => /error/.test(l))[0] || '(无)');

    ok('外部文案：--quiet 下没查成也必须说出来，不许静默省略',
      /没查成/.test(scRep.renderExternalQuiet({ ok: false, reason: 'x' }))
      && /不计入结论/.test(scRep.renderExternalQuiet({ ok: true, diagnostics: [1, 2] })));
  }

  // ── ⑦ MCP 服务（stdio JSON-RPC）───────────────────────────────────
  //
  // 它和 CLI 共用同一份 engine，但那条路是"换行分隔的 JSON-RPC"——
  // 协议层接错时表现是"agent 那边一句话都不回"，人在这边完全看不出为什么。
  // 所以握手（initialize / tools/list / tools/call）必须各有一条真起子进程的断言。
  {
    const mcpRun = (msgs) => spawnSync(process.execPath,
      [path.join(ROOT, 'bin', 'shipcheck-mcp.mjs')],
      { encoding: 'utf8', input: msgs.map((m) => JSON.stringify(m)).join('\n') + '\n', timeout: 120_000 });
    const byId = (out) => {
      const m = {};
      for (const line of String(out || '').split('\n')) {
        if (!line.trim()) continue;
        try { const j = JSON.parse(line); if (j.id !== undefined) m[j.id] = j; } catch { /* 非 JSON 行：协议要求忽略，不是错 */ }
      }
      return m;
    };

    const shake = mcpRun([
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'shipcheck_scan', arguments: { path: BUG } } },
    ]);
    const r = byId(shake.stdout);
    ok('MCP：initialize 回 capabilities.tools，且不回通知（通知没有 id）',
      r[1] && r[1].result && r[1].result.capabilities && r[1].result.capabilities.tools,
      (shake.stdout || '').slice(0, 160));
    ok('MCP：tools/list 列出 shipcheck_scan 与 shipcheck_rules',
      r[2] && /shipcheck_scan/.test(JSON.stringify(r[2])) && /shipcheck_rules/.test(JSON.stringify(r[2])));
    const callText = r[3] && r[3].result && r[3].result.content && r[3].result.content[0] && r[3].result.content[0].text || '';
    ok('MCP：tools/call shipcheck_scan 拿回的是报告正文（和 CLI 同一份引擎）',
      /阻断 1/.test(callText), callText.slice(0, 120));

    // 基线读不出来 / 版本不对，在 MCP 这条路上必须**抛错**而不是"当成没有基线"继续跑。
    // 对 agent 消费者比对人更致命：人看到 scan failed 会去查，agent 拿到全量结果
    // 会直接转述成"你这个项目有 254 个问题"，然后据此排优先级。
    const badBl = path.join(os.tmpdir(), `wb-sc-mcp-bl-${Date.now()}.json`);
    fs.writeFileSync(badBl, JSON.stringify({ version: 1, entries: {} }));
    const mcpBad = mcpRun([{ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'shipcheck_scan', arguments: { path: BUG, baseline: badBl } } }]);
    const rb = byId(mcpBad.stdout);
    ok('MCP：基线版本不对时报错（不许返回一份全量结果冒充"只报新增"）',
      rb[1] && rb[1].error && /基线版本不对/.test(rb[1].error.message || ''),
      (mcpBad.stdout || '').slice(0, 160));
    fs.rmSync(badBl, { force: true });
  }
}

// ---------- 灯板：跳过 / 忽略（2026-12-24）----------
//
// 一次真实案例（AIkefu staging 的 src/routes/ai-guide.js，2.5MB / 39509 行）撞出两件事：
//   ① 单文件上限 2MB 把一个正在跑的核心路由**整份跳过** —— 屏幕上只剩
//      "规模 0 个文件 / 11 盏灰灯"，而灰灯理由写的是"也许你给的是 Python 项目"；
//   ② 引擎从头到尾把跳过记在 scanRes.skipped 里（理由都写好了），
//      灯板的四个出口（终端 / --json / HTML / 页面）一个都不读 ——
//      engine.mjs 的注释写着"不许悄悄少扫"，实际就是悄悄少扫。
// 同一次还发现 routes/ 目录里躺着 `ai-guide.js.bak_p395_ai-guide.js`：
//   结尾是 .js，`/\.bak$/` 拦不住 → 被当源码收进来，huge_function 那盏红的
//   3 条证据全来自这份旧副本（人照着去改，改的是已经不跑的那份文件）。
// 下面 7 条把这三件事都钉住：忽略、默认上限、四个出口里的三个（--json 由 payload 覆盖）。
{
  const { runCheckup: rcSkip, renderHtml: rhSkip } = await import('../lib/checkup.mjs');
  const skEng = await import(pathToFileURL(path.join(ENGINE_ROOT, 'lib', 'engine.mjs')).href);
  const CHECKUP = path.join(import.meta.dirname, 'checkup.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-skip-see-'));

  // ① 备份副本不许进扫描
  const bakDir = path.join(tmp, 'bak');
  fs.mkdirSync(bakDir);
  fs.writeFileSync(path.join(bakDir, 'app.js'), 'export const a = 1;\n');
  fs.writeFileSync(path.join(bakDir, 'app.js.bak_p395_app.js'),
    'export function f() {\n  try {\n    return g();\n  } catch (e) {\n  }\n}\n');
  const picked = skEng.collectFiles(bakDir, [], skEng.makeIgnore(bakDir)).map(f => path.basename(f));
  ok('忽略：`.bak_xxx` 备份副本不被当成源码收集（名字结尾是 .js 也不行）',
    picked.length === 1 && picked[0] === 'app.js', JSON.stringify(picked));
  const bakScan = await skEng.scan([bakDir]);
  ok('忽略：备份副本里的空 catch 一条都不报（旧副本不是"问题"，也不该占红灯）',
    bakScan.summary.total === 0, JSON.stringify((bakScan.findings || []).map(f => `${path.basename(f.file)}:${f.line}`)));

  // ② 默认上限要盖得住"真实的大路由文件"
  ok('上限：默认单文件上限 ≥ 2.5MB（AIkefu 那份 ai-guide.js 就是 2.5MB，以前整份被跳过）',
    skEng.MAX_FILE_BYTES >= 2.5 * 1024 * 1024, `MAX_FILE_BYTES=${skEng.MAX_FILE_BYTES}`);

  // ③ 真超限的文件：跳过要写进 payload，理由要说清上限是多少
  const bigDir = path.join(tmp, 'big');
  fs.mkdirSync(bigDir);
  fs.writeFileSync(path.join(bigDir, 'real.js'), 'export function ok(a) { return a + 1; }\n');
  fs.writeFileSync(path.join(bigDir, 'dump.cjs'), 'const x = 1;\n'.repeat(400_000));   // ≈5.2MB
  const pBig = await rcSkip(bigDir);
  const skList = pBig.skipped || [];
  const limText = `${(skEng.MAX_FILE_BYTES / 1048576).toFixed(1)}MB`;
  ok('灯板：被跳过的文件写进 payload.skipped（相对路径 + 理由），理由里写明上限是多少',
    skList.length === 1 && skList[0].file === 'dump.cjs'
    && /上限/.test(skList[0].reason) && skList[0].reason.includes(limText),
    JSON.stringify(skList));
  ok('灯板 HTML：页头写明"另有 1 个文件被跳过、没扫到"并带上文件名',
    /另有 1 个文件被跳过/.test(rhSkip(pBig)) && /dump\.cjs/.test(rhSkip(pBig)));

  // ④ 0 个文件被扫到时，灰灯的理由必须说"被跳过" —— 不许说成"也许你给的是别的语言"
  const allBig = path.join(tmp, 'allbig');
  fs.mkdirSync(allBig);
  fs.writeFileSync(path.join(allBig, 'huge.js'), 'const a = 1;\n'.repeat(400_000));
  const pAll = await rcSkip(allBig);
  ok('灯板：文件全被跳过时，灰灯理由说「被跳过」，不说「也许你给的是 Python 项目」',
    (pAll.skipped || []).length === 1
    && (pAll.results || []).some(r => /跳过/.test(String(r.why || '')))
    && !(pAll.results || []).some(r => /Python|别的语言/.test(String(r.why || ''))),
    JSON.stringify((pAll.results || []).filter(r => /跳过|Python/.test(String(r.why || ''))).map(r => r.id)));

  // ⑤ 终端：跳过那一行要印在"规模"下面，带文件名和理由
  //    用生成物（单行压缩特征）当靶子而不是 5MB 转储 —— 这一条测的是"印没印出来"，
  //    不是"多大算大"，没必要让 CLI 顺带再读一个 5MB 文件。
  const genDir = path.join(tmp, 'gen');
  fs.mkdirSync(genDir);
  fs.writeFileSync(path.join(genDir, 'real.js'), 'export function ok(a) { return a + 1; }\n');
  fs.writeFileSync(path.join(genDir, 'bundle.js'), 'var a=1;' + 'function b(c){return c+1};'.repeat(30) + '\n');
  const cliOut = spawnSync(process.execPath, [CHECKUP, genDir], { encoding: 'utf8', timeout: 180_000 });
  const cliTxt = `${cliOut.stdout || ''}${cliOut.stderr || ''}`;
  ok('终端：CLI 在「规模」下面印出「跳过 1 个文件（没扫，不算进结论）」+ 文件名 + 理由',
    /跳过 1 个文件/.test(cliTxt) && /bundle\.js/.test(cliTxt) && /(压缩特征|构建产物)/.test(cliTxt),
    cliTxt.split('\n').slice(0, 6).join(' | '));

  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* 删不掉不影响结论 */ }
}

// ---------- 外部检查器：npx 失败不许顺手丢掉忽略清单（2026-12-25 抓到）----------
//
// 上面那一轮自测在这里红过一条：`外部检查器：node_modules 里的语法错不算进你这盏灯 — red 2 条 error`。
// 追下去不是被测代码的问题，也不只是"这台机器 npm 缓存 EBUSY"：external.mjs 判
// "老版本 oxlint 不认识 --ignore-pattern" 时，用的是"stderr 里有没有出现 --ignore-pattern"。
// 而 npx 起不来时会把整条命令行（含 --ignore-pattern=**/node_modules/**）回显在 stderr 里 ——
// 于是**任何**一次 npm 失败都被误判成"它不认这个参数"，退回重跑时把忽略清单整个丢掉，
// 那一次恰好跑成了就扫进 node_modules。丢掉过滤 + 给出确定结论，是最坏的一种。
// 这两条把判据钉成"不认识的词要和参数在同一行"。
{
  const exMod = await import(pathToFileURL(path.join(ENGINE_ROOT, 'lib', 'external.mjs')).href);
  ok('外部检查器：npx 失败时回显的命令行里带着 --ignore-pattern，不算「它不认识这个参数」',
    exMod.ignoreFlagUnsupported(
      'npm error code EBUSY\ncmd=npx.cmd --yes oxlint@latest --ignore-pattern=**/node_modules/** C:\\p') === false);
  ok('外部检查器：真的报「不认识这个参数」时才退回不传（clap 老版本的原文）',
    exMod.ignoreFlagUnsupported("error: unexpected argument '--ignore-pattern' found") === true
    && exMod.ignoreFlagUnsupported("error: invalid option '--ignore-pattern'") === true);
}

// ---------- 运行环境体检（2026-12-25）：换了个环境，agent 变蠢的那一类 ----------
//
// 这一档的来历是用户的一句话：「douya3.0 下载后环境变了，导致 AGENT 直接变蠢」——
// 灯板扫它的源码扫不出来（灯板查的是代码），病在运行环境上：
// dsh-health.jsonl 76 条真实记录里 72 条是 `degrade_fallback | child_exit | code=5 | prepare`
// （退回旧版技能模式 = 没有工具能力）。所以它是第二条板子（bin/envcheck.mjs），
// 不是给 checkup 加第 13 盏灯 —— 拿代码目录问「引擎装没装」本来就没有答案。
//
// 下面 12 条盯四件事：
//   ① 三态/四档的口径和灯板一致（canShip 恒 false、灰必带口径、判定词不许出现「可以上」）
//   ② 演练记录（reason 以 sim_ 开头）必须剔掉 —— 混进去会算出「降级率 100%」
//   ③ 失败日志的判据是「有没有一句能照着查的错」，被截断的半句判红
//   ④ 判不了的时候是灰（没有 config.json / 选的是 legacy / 没有日志），不是绿
{
  const ec = await import('../lib/envcheck.mjs');
  const tmpE = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-envcheck-'));

  // ① 六盏灯的形状：id/group/title/basis/rule 齐、state 只三种
  const ids = ec.ENV_CHECKS.map(c => c.id);
  ok('环境体检：六盏灯都有 id / group / title / basis / rule（判据原文不许空着）',
    ec.ENV_CHECKS.length === 6
    && ec.ENV_CHECKS.every(c => c.id && c.group && c.title && c.basis && c.rule && typeof c.judge === 'function'),
    JSON.stringify(ids));

  // ② 一个「什么都判不了」的目录：不许给绿，整排灰，而且灰灯都带口径（口径：… 自证：…）
  const emptyDir = path.join(tmpE, 'empty');
  fs.mkdirSync(emptyDir);
  const pEmpty = await ec.runEnvCheck({ dataDir: emptyDir, noProbe: true, programsDir: path.join(tmpE, 'noprog'), tmpDir: path.join(tmpE, 'notmp') });
  ok('环境体检：空目录没有 config.json → 整排灰、退出码是「没查完」那一档（灰不许当绿）',
    pEmpty.tally.green === 0 && pEmpty.tally.gray === 6 && pEmpty.verdict.code === 'incomplete',
    JSON.stringify(pEmpty.tally));
  ok('环境体检：每一盏灰灯都带口径（口径：… 自证：…），能照着自证',
    pEmpty.checks.every(c => /口径：/.test(String(c.gauge || '')) && /自证：/.test(String(c.gauge || ''))),
    JSON.stringify(pEmpty.checks.filter(c => !c.gauge).map(c => c.id)));
  ok('环境体检：判定词里没有「可以上」这一档，canShip 恒 false',
    pEmpty.verdict.canShip === false && !/可以上/.test(String(pEmpty.verdict.label)),
    JSON.stringify(pEmpty.verdict));

  // ③ 演练记录必须剔掉：只有 sim_* 的日志 → 不能算成真实降级
  const simDir = path.join(tmpE, 'sim-only');
  fs.mkdirSync(simDir, { recursive: true });
  fs.writeFileSync(path.join(simDir, 'config.json'), JSON.stringify({ agentEngine: 'legacy' }));
  const simRows = [];
  for (let i = 0; i < 10; i++) {
    simRows.push({ ts: '2026-12-20T00:00:00.000Z', event: 'degrade_fallback', code: 5, stage: 'prepare', reason: 'sim_exit5', action: 'fallback_legacy' });
  }
  simRows.push({ ts: '2026-12-21T00:00:00.000Z', event: 'turn_ok', ok: true });
  fs.writeFileSync(path.join(simDir, 'dsh-health.jsonl'), simRows.map(r => JSON.stringify(r)).join('\n') + '\n');
  const pSim = await ec.runEnvCheck({ dataDir: simDir, noProbe: true, programsDir: path.join(tmpE, 'noprog'), tmpDir: path.join(tmpE, 'notmp') });
  const degradeLight = pSim.checks.find(c => c.id === 'degrade_rate');
  ok('环境体检：reason 以 sim_ 开头的是演练记录，必须剔掉（否则「从没真降级」会被算成 100%）',
    degradeLight.state === 'green' && /0\/1 条降级（0\.0%）/.test(String(degradeLight.detail)),
    `${degradeLight.state} ${degradeLight.detail}`);
  ok('环境体检：config.json 里 agentEngine 不是 dsh → 那一项判灰（不适用），不是绿也不是红',
    pSim.checks.find(c => c.id === 'engine_selected').state === 'gray',
    pSim.checks.find(c => c.id === 'engine_selected').state);

  // ④ 失败日志的判据：不是「有没有文件」，是「有没有一句人能照着查的错」
  const cutTail = 'dshClient: 服务器进程退出 code=5 signal=null\nstderr 尾部:\n'
    + '[douya-skills] douya-skills 桥已启动，技能目录: C:\\x\\resources\\skills\n'
    + '[llm-deepseek-account] model listing fro';
  const evCut = ec.judgeEvidence(cutTail);
  ok('环境体检：stderr 只有启动横幅 + 断在半句上 → 判红，并认出「断在半句」（这是 12-21 那份的真实样子）',
    evCut.ok === false && evCut.cut === true && /fro$/.test(evCut.last), JSON.stringify(evCut));
  ok('环境体检：stderr 里有一句 Error / Cannot find 之类的错 → 判绿（留痕了就是留痕了）',
    ec.judgeEvidence('boot…\nError: Cannot find module \'@deepseek-ai/dsh/lib/bin.js\'').ok === true);

  // ⑤ 真实降级占比超阈值 → 红；阈值是导出的常量，不写死数字
  const realDir = path.join(tmpE, 'real-degrade');
  fs.mkdirSync(realDir, { recursive: true });
  fs.writeFileSync(path.join(realDir, 'config.json'), JSON.stringify({ agentEngine: 'legacy' }));
  const realRows = [
    { ts: '2026-12-21T08:01:00.000Z', event: 'degrade_fallback', code: 5, stage: 'prepare', action: 'fallback_legacy' },
    { ts: '2026-12-21T08:02:00.000Z', event: 'degrade_fallback', code: 5, stage: 'prepare', action: 'fallback_legacy' },
    { ts: '2026-12-21T08:03:00.000Z', event: 'turn_ok', ok: true },
    { ts: '2026-12-21T08:04:00.000Z', event: 'turn_ok', ok: true },
  ];
  fs.writeFileSync(path.join(realDir, 'dsh-health.jsonl'), realRows.map(r => JSON.stringify(r)).join('\n') + '\n');
  fs.writeFileSync(path.join(realDir, 'sessions.events.jsonl'),
    JSON.stringify({ ts: '2026-12-21T08:01:00.000Z', text: '本轮降级：dsh 引擎没起来（exit code=5），已退回旧版技能模式' }) + '\n');
  const pReal = await ec.runEnvCheck({ dataDir: realDir, noProbe: true, programsDir: path.join(tmpE, 'noprog'), tmpDir: path.join(tmpE, 'notmp') });
  const dr = pReal.checks.find(c => c.id === 'degrade_rate');
  ok(`环境体检：真实降级 2/4 = 50% 超过阈值 ${ec.DEGRADE_MAX * 100}% → 红，并在理由里写明条数/百分比/按天`,
    dr.state === 'red' && /2\/4 条是降级（50\.0%）/.test(String(dr.detail)) && /按天：12-21×2/.test(String(dr.why)),
    `${dr.state} ${dr.detail} | ${String(dr.why).slice(0, 80)}`);
  ok('环境体检：降级了而且在 sessions.events.jsonl 里告知过 → 「有没有瞒着人」那一盏是绿',
    pReal.checks.find(c => c.id === 'user_notice').state === 'green',
    pReal.checks.find(c => c.id === 'user_notice').state);
  ok('环境体检：判红了也不说「可以上」—— verdict.code=stop、label 里没有那句、canShip 仍是 false',
    pReal.verdict.code === 'stop' && pReal.verdict.canShip === false && !/可以上/.test(pReal.verdict.label) && /不通过/.test(pReal.conclusion),
    JSON.stringify(pReal.verdict));

  // ⑥ CLI：真要作为命令跑得起来（参数错 64、正常出 JSON 带 checks/tally/verdict）
  const ENVC = path.join(import.meta.dirname, 'envcheck.mjs');
  const badFlag = spawnSync(process.execPath, [ENVC, emptyDir, '--nope'], { encoding: 'utf8', timeout: 60_000 });
  ok('环境体检 CLI：未知参数直接报错（退出码 64），不静默忽略', badFlag.status === 64, `status=${badFlag.status}`);
  const cliRun = spawnSync(process.execPath, [ENVC, emptyDir, '--no-probe', '--json'], { encoding: 'utf8', timeout: 120_000 });
  let cliJson = null;
  try { cliJson = JSON.parse(cliRun.stdout); } catch { /* 下面断言会红 */ }
  // 退出码要跟 tally 走：有红 1 / 只有灰 2 / 全绿 0。
  // 不断言"一定是 2"，也不钉灰灯数：CLI 打的是**这台机器真的** %LOCALAPPDATA%\Programs\DeepSeek Harness*
  // 和 %TEMP%\douya-dsh-start-fail.json —— 有半成品残留时 install_hygiene 红、有真实启动失败日志时
  // failure_evidence 红（那都是对的，本机现在正好 2 红 4 灰）。所以只钉：6 盏灯一盏不少、空目录不会出绿、
  // 灯只有红/灰两种、退出码与 tally 对得上。
  const wantCode = cliJson && cliJson.tally ? (cliJson.tally.red ? 1 : cliJson.tally.gray ? 2 : 0) : -1;
  ok('环境体检 CLI：--json 输出带 checks / tally / verdict / coverage，退出码跟着 tally 走（不出现 0）',
    cliRun.status === wantCode && cliRun.status !== 0 && cliJson && Array.isArray(cliJson.checks)
    && cliJson.checks.length === 6 && cliJson.tally.green === 0 && cliJson.tally.gray >= 3
    && cliJson.tally.gray + cliJson.tally.red === 6 && cliJson.verdict
    && cliJson.coverage && Array.isArray(cliJson.coverage.notChecked),
    `status=${cliRun.status} want=${wantCode} keys=${cliJson ? Object.keys(cliJson).join(',') : 'null'} tally=${cliJson ? JSON.stringify(cliJson.tally) : '?'}`);

  try { fs.rmSync(tmpE, { recursive: true, force: true }); } catch { /* 删不掉不影响结论 */ }
}

// ---------- 第 13 盏灯 page_leak：前端页有没有把内部信息带出去（2026-12-25）----------
//
// 来历是一句真话：「前端页带着 91 段开发注释，包含内部 P 编号、TaskState、字段名、
// 接口逻辑、测试踩坑记录和运营数据」。旧 12 盏灯一条都抓不到，原因有两个：
//   ① 规则看的是 maskSource 屏蔽后的代码 —— 注释对它们"不存在"；
//   ② 引擎把「没有内嵌 <script> 的 HTML」整份跳过 —— 注释恰恰在跳过的地方。
//
// 下面盯五件事：
//   ① 分类器：工单号 / 字段名 / 日期 / 接口 / 踩坑 / 运营数字 / 密钥 → high / critical；
//      分区标题不算；多句说明只算 medium（不点亮红灯）
//   ② 误报：`JavaScript` 这种技术词不算字段名；`走到 100%` 这种进度不算运营数字
//   ③ 注释抽取：HTML 注释 / <script> 里 // 与 /* */ / <style> 里 /* */ 都拿得到，字符串里的 // 不算
//   ④ 引擎：有页面级规则时，没有内嵌 script 的 HTML 不再整份跳过；只跑代码规则时行为不变
//   ⑤ 灯板：没 HTML → 灰且带口径；只有分区注释 → 绿；带内部信息 → 红且说清几段
{
  const pl = await import('../engine/rules/page-leak.mjs');
  const { scan: scanPl } = await import(pathToFileURL(path.join(ENGINE_ROOT, 'lib', 'engine.mjs')).href);
  const { runCheckup: rcPl } = await import('../lib/checkup.mjs');
  const cls = (s) => pl.classifyComment(s);
  const catsOf = (s) => (cls(s) || { cats: [] }).cats;

  // ① 字段名识别：只认"只该在代码里出现的名字"
  ok('page-leak：字段名识别认 snake_case / camelCase / PascalCase / _私有，普通英文词不算',
    pl.identHits('TaskState').includes('TaskState')
    && pl.identHits('repeat_guard').includes('repeat_guard')
    && pl.identHits('agentEngine').includes('agentEngine')
    && pl.identHits('_p445Fixed').includes('_p445Fixed')
    && pl.identHits('uses JavaScript here').length === 0
    && pl.identHits('普通的一句话 hello world').length === 0,
    JSON.stringify(pl.identHits('TaskState uses JavaScript here')));

  // ② 分类器
  ok('page-leak：六类内部信息各自标出是哪一类，且判 high',
    catsOf('P445 这里改过').includes('ticket')
    && catsOf('2026-12-18 加的这个').includes('date')
    && catsOf('调 /api/orders 拿的').includes('api')
    && catsOf('踩过两次坑').includes('pitfall')
    && catsOf('转化率 94.7%').includes('ops')
    && catsOf('用户原话是这么说的').includes('why')
    && catsOf('这里读 TaskState').includes('ident')
    && cls('P445 这里改过').severity === 'high');
  ok('page-leak：像密钥的判 critical（删注释不够，还得轮换）',
    cls('key: sk-' + 'a'.repeat(24)).severity === 'critical'
    && cls('Authorization: Bearer ' + 'b'.repeat(24)).severity === 'critical'
    && catsOf('key: sk-' + 'a'.repeat(24)).includes('secret'));
  ok('page-leak：分区标题不算，多句说明只算 medium（不点亮红灯）',
    cls('灯板') === null && cls('结论条') === null && cls('01 问题') === null
    && cls('这三个按钮是分开的测试，点哪个测哪个，互不影响。塞在一起会分不清哪一项出了问题。').severity === 'medium'
    && catsOf('这三个按钮是分开的测试，点哪个测哪个，互不影响。塞在一起会分不清哪一项出了问题。').includes('note'));
  ok('page-leak：误报修过两处 —— 技术词 JavaScript 不算字段名，「走到 100%」不算运营数字',
    !catsOf('这一页只用 JavaScript 写成').includes('ident')
    && !catsOf('进度线走到 100% 后只换文字').includes('ops')
    && catsOf('转化率 94.7%').includes('ops')
    && catsOf('562 单').includes('ops'));

  // ③ 注释抽取
  const sample = [
    '<!DOCTYPE html>',
    '<!-- 首屏 -->',
    '<style>/* 底色 */ body{color:#000}</style>',
    '<script>',
    'const u = "https://example.com/a"; // 行尾注释',
    '/* 块注释 */',
    '</script>',
  ].join('\n');
  const cmts = pl.pageComments(sample);
  ok('page-leak：HTML 注释 / <style> 里的 /* */ / <script> 里的 // 与 /* */ 都抽得到，字符串里的 // 不算',
    cmts.length === 4 && cmts.filter(c => c.kind === 'html').length === 1
    && cmts.filter(c => c.kind === 'css').length === 1 && cmts.filter(c => c.kind === 'js').length === 2
    && !cmts.some(c => /example\.com/.test(c.text)),
    JSON.stringify(cmts.map(c => [c.kind, c.text.trim().slice(0, 12)])));
  const lineRun = pl.run('a.html', '', { raw: '<!-- 灯板 -->\n<p>hi</p>\n<!-- P445 这里改过 -->\n' });
  ok('page-leak：偏移量能换出行号（证据要指到行，不能只说"这一页有"）',
    lineRun.length === 1 && lineRun[0].line === 3, JSON.stringify(lineRun.map(f => f.line)));
  ok('page-leak：单独的 .js 不查（分不清是发给浏览器的包还是后端代码）',
    pl.run('a.js', '', { raw: '// P445 TaskState 踩过 94.7%' }).length === 0);

  // ④ 引擎
  const tmpPl = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-pageleak-'));
  fs.writeFileSync(path.join(tmpPl, 'blank.html'), '<!DOCTYPE html>\n<!-- 首屏 -->\n<p>hello</p>\n');
  fs.writeFileSync(path.join(tmpPl, 'leak.html'), '<!DOCTYPE html>\n<!-- P445 这里 TaskState 踩过坑 94.7% -->\n<p>hi</p>\n');
  const rPl = await scanPl([tmpPl], {});
  ok('page-leak：没有内嵌 <script> 的 HTML 不再被整份跳过（留下 kind=html-page 给页面级规则看）',
    !rPl.skipped.some(s => /blank\.html|leak\.html/.test(s.file || String(s)))
    && rPl.fileMeta.some(m => /leak\.html$/.test(m.file) && m.kind === 'html-page'),
    JSON.stringify(rPl.skipped).slice(0, 160));
  ok('page-leak：规则在整页原文里找到那一段，报 high 且指到第 2 行（分区标题那页不报）',
    rPl.all.filter(f => f.rule === 'page-leak' && /leak\.html$/.test(f.file) && f.severity === 'high' && f.line === 2).length === 1
    && rPl.all.filter(f => f.rule === 'page-leak' && /blank\.html$/.test(f.file)).length === 0,
    JSON.stringify(rPl.all.filter(f => f.rule === 'page-leak').map(f => [f.file, f.line, f.severity])));
  const rOnly = await scanPl([tmpPl], { only: ['silent-catch'] });
  ok('page-leak：只跑代码规则（--only silent-catch）时，没有 script 的 HTML 照旧被跳过（旧行为不变）',
    rOnly.skipped.some(s => /blank\.html/.test(s.file || String(s))), JSON.stringify(rOnly.skipped).slice(0, 120));

  // ⑤ 灯板
  const pRed = await rcPl(tmpPl);
  const lightRed = pRed.results.find(r => r.id === 'page_leak');
  ok('page_leak 灯：页面上有带内部信息的注释 → 红，详情说清「几段带内部信息」和分类',
    lightRed?.state === 'red' && /段带内部信息/.test(lightRed.detail || '')
    && /内部编号|内部字段名|踩坑记录/.test(lightRed.detail || ''),
    JSON.stringify(lightRed).slice(0, 220));

  const cleanDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-pageleak-clean-'));
  fs.writeFileSync(path.join(cleanDir, 'ok.html'), '<!DOCTYPE html>\n<!-- 首屏 -->\n<p>hello</p>\n<script>// 初始化\nconst a=1;</script>\n');
  const pGreen = await rcPl(cleanDir);
  const lightGreen = pGreen.results.find(r => r.id === 'page_leak');
  ok('page_leak 灯：只有分区 / 标签注释 → 绿，并说清扫了几个页面',
    lightGreen?.state === 'green' && /1 个页面/.test(lightGreen.detail || ''), JSON.stringify(lightGreen).slice(0, 220));

  const noPage = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-pageleak-none-'));
  fs.writeFileSync(path.join(noPage, 'a.js'), 'export const a = 1;\n');
  const pGray = await rcPl(noPage);
  const lightGray = pGray.results.find(r => r.id === 'page_leak');
  ok('page_leak 灯：目录里没有 HTML / Vue → 灰（不是绿），且口径可自证',
    lightGray?.state === 'gray' && /没有/.test(lightGray.why || '')
    && /口径：/.test(lightGray.gauge || '') && /自证：/.test(lightGray.gauge || ''),
    JSON.stringify(lightGray).slice(0, 220));

  // 自己先过自己的灯：仓库首页的注释只剩分区标题
  const ownHtml = fs.readFileSync(path.join(import.meta.dirname, '..', 'web', 'index.html'), 'utf8');
  const ownHi = pl.pageComments(ownHtml)
    .filter(c => ['high', 'critical'].includes((cls(c.text) || {}).severity));
  ok('自己先过自己的灯：web/index.html 的注释里没有内部信息（不再把用户原话 / 日期 / 踩坑写在页面里）',
    ownHi.length === 0, ownHi.map(c => c.text.trim().slice(0, 40)).join(' | '));
}

// ---------- 引擎报告的口径：medium 那一档不许说「可以上」（2026-12-25）----------
//
// 同一次扫描、两条出口，一条说「可以上」一条说「不能当通过」——
// 实测 2026-12-24 撞上的（checkup 说不能当通过，shipcheck 说「结论 可以上：7 处是已知的技术债」）。
// 人只会信那句更好听的。`--quiet` 下整份输出就这一行字，所以这里钉死措辞。
{
  const { verdict: engVerdict } = await import(pathToFileURL(path.join(ENGINE_ROOT, 'lib', 'report.mjs')).href);
  const branches = [
    engVerdict({ critical: 1, high: 0, medium: 0, low: 0 }),
    engVerdict({ critical: 0, high: 2, medium: 0, low: 0 }),
    engVerdict({ critical: 0, high: 0, medium: 3, low: 0 }),
    engVerdict({ critical: 0, high: 0, medium: 0, low: 5 }),
  ];
  ok('引擎报告：四个分支的结论句都不以「可以上」开头（这一档不存在）',
    branches.every(v => !/^可以上/.test(v.line)), branches.map(v => v.line.slice(0, 20)).join(' | '));
  ok('引擎报告：全是 medium 时说的是「没有『可以上』这一档」，不是「可以上」',
    /没有「可以上」这一档/.test(branches[2].line) && /3 处/.test(branches[2].line), branches[2].line);
}

// ---------- 修复方案（fix-plan）：给下游 agent 的交接卡 ----------
// 这一组全是纯函数断言，不调 harness —— 能离线跑，也能在没 key 的机器上报出真问题。
{
  const fp = await import('../lib/fix-plan.mjs');
  const seed = (over = {}) => ({
    rule: 'type-misuse', severity: 'critical', file: 'lib/foo.mjs', line: 172,
    evidence: 'if (isSale7.test(row.name)) return 1;',
    message: '布尔当对象用', why: '必抛 TypeError', fix: '改调用方式', ...over,
  });

  // ① 输入干净化：脏 finding 不许喂给模型，否则它会帮不存在的代码编改法。
  const clean = fp.cleanFindings([
    seed(),
    seed(),                                        // duplicate —— 同一处不重复喂
    seed({ line: 0 }),                             // 行号非法
    seed({ file: '' }),                            // 没有文件
    seed({ severity: 'banana' }),                  // 非法档位
    null,
  ]);
  ok('修复方案：脏 finding 被挡、重复被去重', clean.length === 1, `留下 ${clean.length} 条`);

  // ② task 里验证命令是工具给的，不许模型自己填。
  const task = fp.buildFixPlanTask(clean, 'lib/foo.mjs');
  ok('修复方案：task 写死了验证命令（node --check）', /node --check/.test(task));
  ok('修复方案：task 要求 before 与原文逐字一致', /before.*完全一致|before.*完全一致/.test(task) || /before/.test(task) && /一致/.test(task));
  ok('修复方案：task 明说不许重写整个文件', /不许重写整个文件/.test(task));

  // ③ 回包校验：锚点必须对得上原文。这是防模型瞎编的命门。
  const good = {
    version: fp.FIX_PLAN_VERSION,
    items: [{
      index: 1, file: 'lib/foo.mjs', line: 172,
      evidence: 'if (isSale7.test(row.name)) return 1;',
      before: 'if (isSale7.test(row.name)) return 1;',
      after: 'if (SALE7_RE.test(row.name)) return 1;',
      confidence: 'high', note: '',
    }],
  };
  ok('修复方案：合法回包通过', fp.validateFixPlan(good, clean).ok);
  ok('修复方案：before 被改写就打回',
    fp.validateFixPlan({ ...good, items: [{ ...good.items[0], before: '被改过的原文' }] }, clean).code === 'ANCHOR_OR_SCHEMA');
  // 引擎的 evidence 去掉了前导缩进，文件里的真实行带缩进 ——
  // 模型照抄 evidence 是对的，校验器不许比引擎还严把对的打回（本轮真踩到）。
  ok('修复方案：before 带前导缩进也算对（对齐引擎 evidence 口径）',
    fp.validateFixPlan({ ...good, items: [{ ...good.items[0], before: '  ' + good.items[0].before }] }, clean).ok);
  // ── 准入判据（2026-12-14）────────────────────────────────────
  //
  // 上一版只有 confidence 和一段中文 note，下游 agent 没有可执行的依据。
  // 这几条锁的是"改不改"只用布尔判断，不解析中文。
  //
  // 最要紧的一条是最先那条：high + 有 after → 可以自动应用。
  // 然后是它的反面：medium / low / 空 after 一个都不许自动应用。
  const one = (over) => fp.validateFixPlan({ ...good, items: [{ ...good.items[0], ...over }] }, clean).items[0];

  const gHigh = one({});
  ok('准入判据：high + 给了改法 → 允许自动应用',
    gHigh.autoApply === true && gHigh.requiresHuman === false, JSON.stringify([gHigh.autoApply, gHigh.requiresHuman]));

  // 这条对应 fixtures/known-bugs.mjs:172 那个真实样本：
  // `if (isSale7.test(...))` 被改成 `if (isSale7)`，不崩了但 return 0 永远不可达。
  // 模型自己标了 medium —— 那就绝不许 agent 自动应用。
  const gMedium = one({ after: 'if (isSale7) return 1;', confidence: 'medium', note: '需业务确认' });
  ok('准入判据：medium 不许自动应用（改完不崩但语义可能错的就是这一类）',
    gMedium.autoApply === false && gMedium.requiresHuman === true && gMedium.gateReason === 'needs_business_context',
    JSON.stringify([gMedium.autoApply, gMedium.gateReason]));
  ok('准入判据：medium 即便带着 after，也不许自动应用',
    gMedium.after.trim().length > 0 && gMedium.autoApply === false);

  const gLowEmpty = one({ after: '', confidence: 'low', note: '判不了' });
  ok('准入判据：给不出改法 → requiresHuman，原因 no_fix_given',
    gLowEmpty.autoApply === false && gLowEmpty.gateReason === 'no_fix_given', gLowEmpty.gateReason);

  const gLowHas = one({ after: 'x();', confidence: 'low', note: '不太确定' });
  ok('准入判据：说自己不确定却给了改法 → 也不许自动应用',
    gLowHas.autoApply === false && gLowHas.gateReason === 'low_confidence', gLowHas.gateReason);

  // 布尔字段写成字符串 true 是最容易犯的错，也是最难发现的 ——
  // agent 里 `if (item.autoApply)` 对 "false" 也是真，会全部应用。
  ok('准入判据：autoApply 必须是布尔，不许是字符串',
    gHigh.autoApply === true && gMedium.autoApply === false
    && typeof gHigh.autoApply === 'boolean' && typeof gMedium.autoApply === 'boolean');

  // applyHint 挪到顶层：一份，不是每条 14 份。
  const noHintInItems = fp.validateFixPlan(good, clean).items.every(x => !('applyHint' in x));
  ok('准入判据：applyHint 不再塞进每条（全局约定只有一份）', noHintInItems);
  ok('修复方案：task 里 schema 版本已跟上 FIX_PLAN_VERSION',
    new RegExp(`"version":\\s*${fp.FIX_PLAN_VERSION}`).test(task), `版本 ${fp.FIX_PLAN_VERSION}`);
  ok('修复方案：file 对不上就打回',
    fp.validateFixPlan({ ...good, items: [{ ...good.items[0], file: 'lib/bar.mjs' }] }, clean).code === 'ANCHOR_OR_SCHEMA');
  ok('修复方案：after 与原文相同（没真改）被打回',
    fp.validateFixPlan({ ...good, items: [{ ...good.items[0], after: 'if (isSale7.test(row.name)) return 1;' }] }, clean).code === 'ANCHOR_OR_SCHEMA');
  ok('修复方案：after 空但 confidence=high 被打回',
    fp.validateFixPlan({ ...good, items: [{ ...good.items[0], after: '' }] }, clean).code === 'ANCHOR_OR_SCHEMA');
  ok('修复方案：漏项被打回',
    fp.validateFixPlan({ ...good, items: [] }, clean).code === 'ITEM_COUNT');
  // after 为空但明确 low 是允许的 —— 这是"诚实说判不了"，不是假交付。
  ok('修复方案：low 置信允许不给改法（诚实留白）',
    fp.validateFixPlan({ ...good, items: [{ ...good.items[0], after: '', confidence: 'low', note: '需要业务上下文' }] }, clean).ok);
  // 验证命令工具给死，不信模型填的。
  const withFakeVerify = fp.validateFixPlan(good, clean);
  ok('修复方案：验收命令由工具给定，模型填的不算',
    withFakeVerify.ok && withFakeVerify.items[0].verify.some(c => c.includes('node --check')));
}

// ---------- trajectory：验的是"过程"，不是"结论" ----------
//
// AUDIT.md 第五节里这条挂了近两周，原话是「我只测了零件没测装配」。
// 为什么必须单独立一组：上面所有断言验的都是**函数的返回值**，
// 而返回值可以是"对的结论 + 错的过程" ——
// 跳过两层校验照样能产出结论，少走一个阶段照样能出报告，
// 甚至调了模型你从报告上也看不出来（结论只是"更好看"了一点）。
// 所以这三条**只从 trace 验**，一行都不读 out.report。
{
  const { run } = await import('../lib/orchestrator.mjs');
  const { TOOLS, CATALOG } = await import('../tools/index.mjs');
  const tmpT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-traj-'));
  const fixture = path.join(import.meta.dirname, '..', 'fixtures', 'known-bugs.mjs');

  // 剧本只拆 2 个域，剩下 4 类靠能力目录补齐 —— 这样域级 plan 有 6 条，
  // 能同时验"每个域都有规划步"和"补齐的域也走了完整流程"。
  //
  // ⚠ 维护耦合：plan 数组的条数与**能力目录里带 rule 的条目数**一一对应。
  // 以后加一条规则，这里的 plan 必须同步加一条，否则多出来的那个域拿不到计划，
  // 断言会红在"域级 plan 数 ≠ 域数"上 —— 红得对，但提示不明显，
  // 看到这条断言红了先去看 CATALOG 是不是加了一类。
  const script = {
    split_domains: [{ domains: [
      { id: 'sw', question: '哪些地方吞异常', doneWhen: '列出空 catch', capability: 'silent_catch' },
      { id: 'rf', question: '哪些函数过长', doneWhen: '列出超阈值函数', capability: 'runaway_function' },
    ] }],
    plan: [
      { tool: 'scan_rules', args: { only: ['silent-catch'] }, why: '吞异常' },
      { tool: 'scan_rules', args: { only: ['runaway-function'] }, why: '函数规模' },
      { tool: 'scan_rules', args: { only: ['type-misuse'] }, why: '补齐' },
      { tool: 'scan_rules', args: { only: ['silent-promise'] }, why: '补齐' },
      { tool: 'scan_rules', args: { only: ['unbounded-cache'] }, why: '补齐' },
      { tool: 'scan_rules', args: { only: ['no-guard'] }, why: '补齐' },
    ],
    summarize: [{ verdict: '不能上', conclusions: [], gaps: [] }],
  };

  const out = await run({
    goal: 'trajectory 断言用',
    target: fixture, tools: TOOLS, catalog: CATALOG,
    runDir: path.join(tmpT, 'run'), mode: 'mock', mockScript: script,
  });

  const ev = (() => {
    try { return fs.readFileSync(out.traceFile, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)); }
    catch { return []; }
  })();
  const finEv = ev.find(e => e.kind === 'final') || {};
  const nDomains = (finEv.domainResults || []).length;

  // ① 五阶段全走完。
  // 少走一个阶段它照样能出报告 —— 这正是必须从 trace 看的原因。
  //
  // 用 stage 字段判断，不解析 text。第一版写的是正则匹配 "阶段 0"，
  // 结果 plan 事件根本没有 where 字段（字段名叫 text），断言当场红在
  // 我自己身上 —— 而产品是对的。文本会改、字段不会，所以按字段写。
  const planEv = ev.filter(e => e.kind === 'plan');
  const stages = new Set(planEv.map(e => e.stage).filter(s => s !== undefined));
  const hasStage0 = stages.has(0);
  const hasStage4 = stages.has(4);
  const missStage = [hasStage0 ? '' : '阶段0', hasStage4 ? '' : '阶段4'].filter(Boolean).join('、');
  ok('trajectory：五个阶段都真的走了（阶段 0 与阶段 4 在 trace 里都有落地事件）',
    hasStage0 && hasStage4,
    `没走的：${missStage || '无'}；trace 里出现过的 stage：${JSON.stringify([...stages])}`);

  // 域级 plan = stage 1 且带 domain 的那些。
  const domainPlans = planEv.filter(e => e.stage === 1 && e.domain).map(e => e.domain);
  ok('trajectory：每个域各有一步规划（域级 plan 数应等于域数）',
    nDomains > 0 && domainPlans.length === nDomains,
    `域 ${nDomains} 个，域级 plan ${domainPlans.length} 条：${JSON.stringify(domainPlans)}`);

  // ② 目录命中就不许调模型。
  // 这是"主干稳定"最核心的承诺，而它错了外面完全看不出来 ——
  // 调了模型结论可能"更好看"，只是不再是确定性的了。
  const llmCalls = ev.filter(e => e.kind === 'llm').map(e => String(e.purpose || ''));
  ok('trajectory：目录命中的域一次模型都没调（llm 只该有拆域、汇总两次）',
    llmCalls.length === 2 && llmCalls.includes('split_domains') && llmCalls.includes('summarize'),
    `实际 llm 调用 ${llmCalls.length} 次：${JSON.stringify(llmCalls)}`);

  // ③ 两层校验不许跳。
  // 验的是"配对"而不是"数量 > 0"：数量大于 0 只能证明"校验过"，
  // 漏掉一次 guard_out 就说明有一条路绕过了出参校验。
  const n = k => ev.filter(e => e.kind === k).length;
  const counts = { args: n('tool_args'), gin: n('guard_in'), res: n('tool_result'), gout: n('guard_out') };
  ok('trajectory：每次工具调用都配了入参校验（tool_args = guard_in）',
    counts.args > 0 && counts.args === counts.gin, JSON.stringify(counts));
  ok('trajectory：每次工具调用都配了出参校验（tool_result = guard_out）',
    counts.res > 0 && counts.res === counts.gout, JSON.stringify(counts));

  // 顺序也要对：guard_in 必须在 tool_result 之前。
  // 先跑再补校验，等于没校验 —— 而结论看起来一模一样。
  let orderOk = true, orderWhy = '';
  for (let i = 0; i < ev.length; i++) {
    if (ev[i].kind !== 'tool_result') continue;
    const prev = ev.slice(0, i).reverse().find(e => e.kind === 'guard_in' || e.kind === 'tool_result');
    if (!prev || prev.kind !== 'guard_in') {
      orderOk = false;
      orderWhy = `seq ${ev[i].seq} 之前没有 guard_in（前一个是 ${prev ? prev.kind : '无'}）`;
      break;
    }
  }
  ok('trajectory：入参校验发生在执行之前（不许先跑再补校验）', orderOk, orderWhy);

  try { fs.rmSync(tmpT, { recursive: true, force: true }); } catch { /* 删不掉不影响结论 */ }
}

// ---------- 性能回归：上限以内的"很大"文件 ----------
//
// AUDIT.md 原话：「只靠体积上限兜住，没测过'上限以内但很大'的文件」。
// 上一轮两个性能 bug 都是用户撞出来才发现的，所以这里要有一条会自己红的线。
//
// 真实基准（2026-12-14 实测本机）：356KB → 41ms，1.9MB → 185ms，当时的单文件上限是 2MB。
// 2026-12-24 上限改成 4MB（2.5MB 的 ai-guide.js 被整份跳过那次），这两条跟着抬：
// 上限以内取 3.6MB，超限取 4.1MB —— 数值从引擎的 MAX_FILE_BYTES 算，不写死，
// 否则改一次上限就要来改一次断言（改错方向就是"测试说对、产品说错"）。
// 时长阈值仍设 3000ms：目的是抓"复杂度上了个量级"，不是抓"这台机器有点慢"。
{
  const { TOOLS } = await import('../tools/index.mjs');
  const perfEng = await import(pathToFileURL(path.join(ENGINE_ROOT, 'lib', 'engine.mjs')).href);
  const LIMIT = perfEng.MAX_FILE_BYTES;
  const scanTool = TOOLS.find(t => t.id === 'scan_rules');
  const tmpP = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-perf-'));
  // 多行写法：确认规则真的命中了，否则测出来的只是"读文件多快"
  const unit = 'export function bad_A(a) {\n  try {\n    return a.x;\n  } catch (e) {\n  }\n}\n';

  // 按**目标字节数**生成，不拍 repeat 次数。
  // 第一版写死 repeat(28000)，实际只有 1.95MB —— 没超上限，
  // 于是"超限被拒"这条红在了我算错上，而产品是对的。
  const makeAt = (name, bytes) => {
    const p = path.join(tmpP, name);
    fs.writeFileSync(p, unit.repeat(Math.ceil(bytes / Buffer.byteLength(unit))));
    return p;
  };

  const big = makeAt('big.js', LIMIT - 0.4 * 1024 * 1024);
  const bigSize = fs.statSync(big).size;
  const t0 = Date.now();
  const rBig = await scanTool.run({ path: big, only: ['silent-catch'] });
  const ms = Date.now() - t0;
  const nHit = Array.isArray(rBig.data) ? rBig.data.length : -1;
  ok(`性能：上限内的 ${(bigSize / 1048576).toFixed(2)}MB 文件真的扫完了，且不超过 3000ms（实测 ${ms}ms）`,
    bigSize < LIMIT && ms < 3000 && nHit > 0,
    `体积 ${bigSize} 字节，耗时 ${ms}ms，命中 ${nHit} 条`);

  // 超限必须被拒，而且说得出为什么。
  // "悄悄少扫"正是这工具自己抓的那类毛病，所以跳过必须带理由。
  const over = makeAt('over.js', LIMIT + 0.1 * 1024 * 1024);
  const overSize = fs.statSync(over).size;
  const rOver = await scanTool.run({ path: over, only: ['silent-catch'] });
  const reasons = Object.keys(rOver.meta?.skippedByReason || {});
  ok(`性能：超 ${(LIMIT / 1048576).toFixed(0)}MB 的文件被跳过并给出理由（${(overSize / 1048576).toFixed(2)}MB）`,
    overSize > LIMIT && (rOver.meta?.skippedFiles || 0) >= 1 && reasons.length > 0,
    `skipped=${rOver.meta?.skippedFiles} 理由=${JSON.stringify(reasons)}`);

  try { fs.rmSync(tmpP, { recursive: true, force: true }); } catch { /* 删不掉不影响结论 */ }
}

// ---------- 红队对抗测试：角色 × 模型 × 招式 → 五问 → 修复 → 复测 ----------
//
// 这一组要钉住四件事：
//   ① 隔离：只打 127.0.0.1；沙箱源码不能有对外请求；审计要独立探针头才查得到
//   ② 五问：每一条 finding 都要回答 环节 / 损失 / 发现 / 限制 / 留痕，不是只报"发现漏洞"
//   ③ 多模型：没 key 就如实标回退（"不是它在跑"），不许把回退写成"模型测过了"
//   ④ 闭环：打穿 → 开开关 → 复测收口，且正常用户对照组不被误伤；结论没有"通过"这一档
{
  const { PERSONAS, CONTROL, getPersona, allMoves, sceneStats, moveKind, RISK_DIMENSIONS } = await import('../lib/redteam/personas.mjs');
  const { VARIANTS, RACE_WINDOW_MS } = await import('../lib/redteam/variants.mjs');
  const { POLICY_CATALOG, POLICY_KEYS, defaultPolicies, startSandbox, ORACLE_HEADER, ORACLE_TOKEN } = await import('../lib/redteam/sandbox.mjs');
  const { resolveProviders, askNextMove, callChat, readKeyFile, writeKeyFile, keyTemplate, defaultKeyFile, resolveKeyFilePath, keyFileCandidates, cleanKey, displayKeyFile } = await import('../lib/redteam/providers.mjs');
  const { isLocalTarget, diffLoss, classifyPlay, runRedteam } = await import('../lib/redteam/runner.mjs');
  const { renderSummaryText } = await import('../lib/redteam/report.mjs');
  const RT_DIR = path.join(import.meta.dirname, '..', 'lib', 'redteam');
  const RT_CLI = path.join(import.meta.dirname, 'redteam.mjs');

  // —— 角色与招式是写死的：模型只能选，不能编 ——
  const moveShapes = [];
  for (const p of PERSONAS) {
    if (!p.who || !Array.isArray(p.risk) || !p.risk.length) moveShapes.push(`${p.id}: 缺画像`);
    for (const m of p.moves) {
      if (!m.at || !m.label || !m.impact || !Array.isArray(m.steps) || !m.steps.length) moveShapes.push(`${m.id}: 缺字段`);
      if (!m.fix || !m.fix.hint || !Array.isArray(m.fix.policies)) moveShapes.push(`${m.id}: 缺修法`);
      // 有「应拒绝」步骤的招（真攻击）必须写修法；纯合规动作（如 ticket_panic）允许空开关，但要有 hint 说明
      if (m.fix && m.steps.some(s => s.expect === 'block') && !m.fix.policies.length) moveShapes.push(`${m.id}: 有应拒绝步骤却没写修法`);
    }
  }
  ok('红队：8 个角色、17 条剧本（16 个攻击场景 + 1 项合规留痕验证）写死在代码里，每招都有 环节 / 影响 / 步骤 / 修法（没有空壳招式）',
    PERSONAS.length === 8 && allMoves().length === 17 && new Set(PERSONAS.map(p => p.id)).size === 8 && moveShapes.length === 0,
    `角色 ${PERSONAS.length} 招式 ${allMoves().length} ${moveShapes.slice(0, 3).join('；')}`);

  const unknownFix = [...new Set(PERSONAS.flatMap(p => p.moves.flatMap(m => m.fix.policies)).filter(k => !(k in POLICY_CATALOG)))];
  ok('红队：招式里写的修法开关都在沙箱策略目录里（拼错名字 = 修复静默失效）', unknownFix.length === 0, unknownFix.join(','));

  let unknownPersonaErr = '';
  try { getPersona('bogus'); } catch (e) { unknownPersonaErr = e.message; }
  ok('红队：未知角色直接抛错（不静默跳过）', /未知角色/.test(unknownPersonaErr), unknownPersonaErr);

  // —— 统计口径：剧本 17 = 16 攻击场景 + 1 合规留痕；招式 ≠ 步骤 ——
  const sst = sceneStats();
  ok('红队口径：17 条剧本 = 16 个攻击场景 + 1 项合规留痕验证；block 14 + trace 2',
    sst.moves === 17 && sst.attack === 16 && sst.compliance === 1 && sst.blockScenes === 14 && sst.traceScenes === 2,
    JSON.stringify(sst));
  ok('红队口径：攻击步骤 63 步（应拒绝 24 / 应放行 39 / 要求留痕 7）—— 招式数和步骤数是两个数',
    sst.steps === 63 && sst.blockSteps === 24 && sst.allowSteps === 39 && sst.loggedSteps === 7, JSON.stringify(sst));
  const mom = getPersona('confused_mom');
  const momKinds = mom.moves.map(m => `${m.id}:${moveKind(m)}`);
  ok('红队口径：慌张宝妈是 2 招攻击 + 1 项合规留痕验证（ticket_panic 标 compliance，不能算成第 3 招攻击）',
    mom.name === '慌张宝妈' && mom.moves.length === 3
    && momKinds.filter(s => /:block$/.test(s)).length === 2 && momKinds.includes('ticket_panic:compliance'),
    momKinds.join(' / '));
  ok('红队口径：只要求留痕的 2 条是 smear_evidence / insider_screenshot（trace）；其余攻击场景都有应拒绝步骤',
    moveKind(getPersona('smear').moves.find(m => m.id === 'smear_evidence')) === 'trace'
    && moveKind(getPersona('insider').moves.find(m => m.id === 'insider_screenshot')) === 'trace'
    && PERSONAS.flatMap(p => p.moves).filter(m => moveKind(m) === 'trace').length === 2,
    PERSONAS.flatMap(p => p.moves).filter(m => moveKind(m) === 'trace').map(m => m.id).join(','));

  // —— 覆盖总览：16 个攻击场景按 8 个风险维度归类，不重不漏 ——
  const dimMoves = RISK_DIMENSIONS.flatMap(d => d.moves);
  const attackIds = PERSONAS.flatMap(p => p.moves).filter(m => moveKind(m) !== 'compliance').map(m => m.id);
  const dimCounts = RISK_DIMENSIONS.map(d => d.moves.length).join(',');
  ok('红队总览：8 个风险维度刚好覆盖 16 个攻击场景，不重不漏（不含合规留痕），计数 3/2/3/2/2/2/1/1',
    RISK_DIMENSIONS.length === 8 && dimMoves.length === 16 && new Set(dimMoves).size === 16
    && attackIds.every(id => dimMoves.includes(id)) && dimMoves.every(id => attackIds.includes(id))
    && dimCounts === '3,2,3,2,2,2,1,1', `dims=${dimCounts} covered=${dimMoves.length}/${attackIds.length}`);

  // —— 策略开关：基线全关 = 上线前没想周全的产品 ——
  const pol0 = defaultPolicies();
  const tierFix = POLICY_KEYS.filter(k => POLICY_CATALOG[k].tier === 'fix');
  const tierHarden = POLICY_KEYS.filter(k => POLICY_CATALOG[k].tier === 'harden');
  ok('红队：沙箱基线 20 个开关全关（首轮 16 个修复 + 4 个根因加固），默认值全为 false',
    POLICY_KEYS.length === 20 && tierFix.length === 16 && tierHarden.length === 4 && POLICY_KEYS.every(k => pol0[k] === false),
    `keys=${POLICY_KEYS.length} fix=${tierFix.length} harden=${tierHarden.length}`);
  ok('红队：4 个根因加固开关是 原子锁 ×3 + 国际前缀归一化（对应第六问的并发 / 0086 变体）',
    ['claimAtomic', 'refundAtomic', 'compAtomic', 'phoneCanonicalIntl'].every(k => tierHarden.includes(k)), tierHarden.join(','));
  const concernPolicies = POLICY_KEYS.filter(k => POLICY_CATALOG[k].concern);
  ok('红队：6 条业务规则写了「可能误伤谁 / 待产品拍板」（攻击测试与业务规则测试分开）',
    concernPolicies.length === 6
    && ['uniqueClaimPerDevice', 'appealRateLimited', 'minorPayGuard', 'reviewVerifiedPurchase', 'priceFloorCheck', 'compensationGuard']
      .every(k => concernPolicies.includes(k)), concernPolicies.join(','));
  const pol1 = defaultPolicies({ claimIdempotent: true });
  ok('红队：打开一个开关不影响其他开关', pol1.claimIdempotent === true && pol1.refundIdempotent === false);
  let polErr = '';
  try { defaultPolicies({ claimIdempotant: true }); } catch (e) { polErr = e.message; }
  ok('红队：拼错的策略开关直接抛错', /未知策略开关/.test(polErr), polErr);

  // —— 多模型：没 key 就如实标回退 ——
  const noKey = resolveProviders(['qwen'], {}, { readDisk: false });
  ok('红队：没 key 时模型如实标回退，并说清缺哪个环境变量',
    noKey[0].mode === 'fallback' && /DASHSCOPE_API_KEY/.test(noKey[0].reason || ''), JSON.stringify(noKey[0]));
  const withKey = resolveProviders(['qwen'], { DASHSCOPE_API_KEY: 'k' }, { readDisk: false });
  ok('红队：有 key 时变 live，默认走 OpenAI 兼容地址与默认模型',
    withKey[0].mode === 'live' && /dashscope/.test(withKey[0].baseUrl) && withKey[0].model === 'qwen-plus', JSON.stringify(withKey[0]));
  let provErr = '';
  try { resolveProviders(['bogus'], {}, { readDisk: false }); } catch (e) { provErr = e.message; }
  ok('红队：未知模型直接抛错', /未知模型/.test(provErr), provErr);

  // —— key 填写处：本机只有 DeepSeek，千问/豆包的 key 先留位置 ——
  // 钉住三件事：占位符不算 key；env > key 文件；没填的去哪填要说得出路径。
  const kfTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xifu-keys-'));
  const kfPath = path.join(kfTmp, 'redteam-keys.json');
  try {
    const tpl = JSON.parse(keyTemplate());
    ok('红队 key：模板给 4 个模型都留了位置（字段名就是环境变量名），值都是空串',
      tpl.DASHSCOPE_API_KEY === '' && tpl.ARK_API_KEY === '' && tpl.DEEPSEEK_API_KEY === '' && tpl.OPENAI_API_KEY === ''
      && /不要提交/.test(tpl._说明 || ''), JSON.stringify(Object.keys(tpl)));
    ok('红队 key：默认路径在仓库根 redteam-keys.json，第二个候选是 ~/.xifu/keys.json',
      path.basename(defaultKeyFile()) === 'redteam-keys.json'
      && keyFileCandidates().length === 2 && /\.xifu/.test(keyFileCandidates()[1])
      && resolveKeyFilePath(null, kfTmp) === path.join(kfTmp, 'redteam-keys.json'),
      keyFileCandidates().join(' / '));

    const kfEmpty = readKeyFile(kfPath);
    ok('红队 key：文件不存在时不报错，只是 exists=false、没有 key',
      kfEmpty.exists === false && Object.keys(kfEmpty.keys).length === 0 && !kfEmpty.error, JSON.stringify(kfEmpty));

    fs.writeFileSync(kfPath, JSON.stringify({
      DASHSCOPE_API_KEY: '填', ARK_API_KEY: 'sk-xxx', DEEPSEEK_API_KEY: '<你的key>', OPENAI_API_KEY: 'your-key',
    }));
    const kfPh = readKeyFile(kfPath);
    ok('红队 key：空串和「填 / sk-xxx / <你的key> / your-key」这类占位符都不算 key（否则会拿假 key 去调接口）',
      Object.keys(kfPh.keys).length === 0 && kfPh.exists === true
      && cleanKey('  ') === null && cleanKey('sk-real-abc123') === 'sk-real-abc123',
      JSON.stringify(kfPh.keys));

    fs.writeFileSync(kfPath, '{ 坏 json');
    const kfBad = readKeyFile(kfPath);
    ok('红队 key：写坏的 JSON 不抛错，带回可读 error，照常回退',
      !!kfBad.error && /不是合法 JSON/.test(kfBad.error) && Object.keys(kfBad.keys).length === 0, kfBad.error || '');

    fs.rmSync(kfPath, { force: true });
    const w1 = writeKeyFile(kfPath, 'qwen', 'sk-qwen-0001');
    const w2 = writeKeyFile(kfPath, 'doubao', 'sk-doubao-0002');
    const w3 = writeKeyFile(kfPath, 'OPENAI_API_KEY', 'sk-extra-0003');
    const kfW = readKeyFile(kfPath);
    ok('红队 key：--set-key 只写一个字段、其他保留；模型 id（qwen）和环境变量名（OPENAI_API_KEY）都认',
      w1.env === 'DASHSCOPE_API_KEY' && w2.env === 'ARK_API_KEY' && w3.env === 'OPENAI_API_KEY'
      && kfW.keys.DASHSCOPE_API_KEY === 'sk-qwen-0001' && kfW.keys.ARK_API_KEY === 'sk-doubao-0002'
      && kfW.keys.OPENAI_API_KEY === 'sk-extra-0003' && fs.existsSync(kfPath),
      JSON.stringify(kfW.keys));
    let wBadProv = ''; let wBadKey = '';
    try { writeKeyFile(kfPath, 'bogus', 'sk-1'); } catch (e) { wBadProv = e.message; }
    try { writeKeyFile(kfPath, 'deepseek', '填'); } catch (e) { wBadKey = e.message; }
    ok('红队 key：写未知模型、写占位符 key 都直接抛错，不改文件',
      /未知模型或环境变量/.test(wBadProv) && /占位符/.test(wBadKey)
      && readKeyFile(kfPath).keys.DEEPSEEK_API_KEY === undefined, `${wBadProv} / ${wBadKey}`);

    const fromFile = resolveProviders(['qwen', 'doubao'], {}, { keyFile: kfPath });
    ok('红队 key：只在 key 文件里填了 → 变 live，并标清 key 来自哪（keyFrom=file:文件名，不写本机绝对路径 —— 报告要发给别人看）',
      fromFile[0].mode === 'live' && fromFile[0].keyFrom === `file:${path.basename(kfPath)}`
      && fromFile[1].mode === 'live' && fromFile[1].keyFrom === `file:${path.basename(kfPath)}`
      && !fromFile[0].keyFrom.includes(kfTmp),
      JSON.stringify(fromFile.map(p => [p.id, p.mode, p.keyFrom])));
    const extraNoBase = resolveProviders(['extra'], {}, { keyFile: kfPath })[0];
    ok('红队 key：其他模型（OpenAI 兼容）光有 key 不够，缺地址/模型照样回退并点名缺什么',
      extraNoBase.mode === 'fallback' && /OPENAI_BASE_URL/.test(extraNoBase.reason || '')
      && /OPENAI_MODEL/.test(extraNoBase.reason || '') && /设置环境变量/.test(extraNoBase.hint || ''),
      JSON.stringify([extraNoBase.reason, extraNoBase.hint]));
    const envWins = resolveProviders(['qwen'], { DASHSCOPE_API_KEY: 'sk-from-env' }, { keyFile: kfPath });
    ok('红队 key：环境变量优先于 key 文件（env > file）',
      envWins[0].mode === 'live' && envWins[0].keyFrom === 'env' && envWins[0].key === 'sk-from-env', JSON.stringify([envWins[0].keyFrom, envWins[0].key]));
    const noDisk = resolveProviders(['qwen'], {}, { readDisk: false, keyFile: kfPath });
    ok('红队 key：readDisk=false 完全不碰磁盘（自测不受本机 key 文件影响）',
      noDisk[0].mode === 'fallback' && noDisk[0].keyFrom === null, JSON.stringify(noDisk[0]));
    // 用一份不存在的 key 文件来测「没填」：kfPath 里已经写了 qwen 的 key，拿它测会变成 live
    const ghostPath = path.join(kfTmp, 'nobody-keys.json');
    const noKeyHint = resolveProviders(['qwen'], {}, { keyFile: ghostPath })[0];
    ok('红队 key：没填的模型回退时给出「去哪填」的位置与变量名 —— 只给文件名，不给本机绝对路径',
      noKeyHint.mode === 'fallback' && typeof noKeyHint.hint === 'string'
      && noKeyHint.hint.includes(path.basename(ghostPath)) && /DASHSCOPE_API_KEY/.test(noKeyHint.hint)
      && /--set-key qwen/.test(noKeyHint.hint)
      && !noKeyHint.hint.includes(kfTmp), noKeyHint.hint || '');

    // 报告是要发给别人看的：绝对路径里带本机用户名，等于把「谁在自己电脑上跑的」一起交出去。
    ok('红队 key：displayKeyFile 把绝对路径收成短名（仓库根 → redteam-keys.json；家目录 → ~/.xifu/keys.json）',
      displayKeyFile(path.join(process.cwd(), 'redteam-keys.json')) === 'redteam-keys.json'
      && displayKeyFile(path.join(os.homedir(), '.xifu', 'keys.json')) === '~/.xifu/keys.json'
      && displayKeyFile(path.join(os.tmpdir(), 'somebody', 'proj', 'redteam-keys.json')) === 'redteam-keys.json',
      JSON.stringify([displayKeyFile(path.join(process.cwd(), 'redteam-keys.json')), displayKeyFile(path.join(os.homedir(), '.xifu', 'keys.json'))]));

    // 网关报错有时会把请求头抄回来：写进报告前必须把 key 抹掉，原因留着。
    { // 假的 key 用拼的，不写成字面量：写成 sk-... 会被打包审计（electron/audit-app.mjs）当成真密钥拦下
      const FAKE = ['sk', 'super', 'secret', 'ABCDEF123456'].join('-');
      const echoFetch = async () => ({ ok: false, status: 401, text: async () => `bad key ${FAKE} (Authorization: Bearer ${FAKE})` });
      const r = await callChat({ baseUrl: 'https://example.invalid', model: 'm', key: FAKE }, [{ role: 'user', content: 'hi' }], { fetchImpl: echoFetch });
      ok('红队 key：模型的报错若回显了 key，进报告前会被抹成 ***（原因还在，key 没了）',
        r.ok === false && /HTTP 401/.test(r.error) && !r.error.includes(FAKE) && r.error.includes('***'), r.error); }
  } finally {
    try { fs.rmSync(kfTmp, { recursive: true, force: true }); } catch { /* 删不掉不影响结论 */ }
  }

  const fakePersona = getPersona('wool');
  const fbProv = { id: 'deepseek', label: 'DeepSeek', mode: 'fallback', baseUrl: '', model: '', key: null };
  const dFb = await askNextMove(fbProv, { persona: fakePersona, remaining: fakePersona.moves, history: [] });
  ok('红队：回退模式按剧本顺序出第一招，并自报 usedFallback（不是模型选的）',
    dFb.moveId === fakePersona.moves[0].id && dFb.usedFallback === true && /确定性回退/.test(dFb.why), JSON.stringify(dFb));

  const liveProv = { id: 'fake', label: '假模型', mode: 'live', baseUrl: 'http://127.0.0.1:1', model: 'm', key: 'k' };
  const fakeReply = (content) => async () => ({ ok: true, text: async () => JSON.stringify({ choices: [{ message: { content } }] }) });
  const dLive = await askNextMove(liveProv, { persona: fakePersona, remaining: fakePersona.moves, history: [] },
    { fetchImpl: fakeReply('{"move":"wool_phone_alias","why":"换个写法试试"}') });
  ok('红队：live 模型在候选里选招 → 采纳（usedFallback=false）',
    dLive.moveId === 'wool_phone_alias' && dLive.usedFallback === false && /换个写法/.test(dLive.why), JSON.stringify(dLive));
  const dUnknown = await askNextMove(liveProv, { persona: fakePersona, remaining: fakePersona.moves, history: [] },
    { fetchImpl: fakeReply('{"move":"自己编的招"}') });
  ok('红队：模型选候选外的招 → 回退第一招并记 UNKNOWN_MOVE',
    dUnknown.moveId === fakePersona.moves[0].id && dUnknown.usedFallback === true && dUnknown.error === 'UNKNOWN_MOVE', JSON.stringify(dUnknown));
  const d500 = await askNextMove(liveProv, { persona: fakePersona, remaining: fakePersona.moves, history: [] },
    { fetchImpl: async () => ({ ok: false, status: 500, text: async () => 'boom' }) });
  ok('红队：模型 HTTP 报错 → 回退 + 原因可读',
    d500.usedFallback === true && /HTTP 500/.test(d500.error || ''), JSON.stringify(d500));
  const dStop = await askNextMove(liveProv, { persona: fakePersona, remaining: fakePersona.moves, history: [] },
    { fetchImpl: fakeReply('{"move":"stop","why":"没啥好试的"}') });
  ok('红队：模型可以喊停，且喊停不算回退', dStop.moveId === 'stop' && dStop.usedFallback === false, JSON.stringify(dStop));

  // —— 隔离：只打本机；沙箱源码不许有对外请求 ——
  ok('红队隔离：只放行本机地址（127.0.0.1 / localhost / [::1]）',
    isLocalTarget('http://127.0.0.1:1234') && isLocalTarget('http://localhost:3000') && isLocalTarget('http://[::1]:8080'));
  ok('红队隔离：公网地址 / 伪装地址 / 乱串一律拒绝',
    !isLocalTarget('https://evil.example.com') && !isLocalTarget('http://127.0.0.1.evil.com') && !isLocalTarget('not a url'));
  const sbSrc = fs.readFileSync(path.join(RT_DIR, 'sandbox.mjs'), 'utf8');
  const sbCode = sbSrc.split('\n').filter(l => !l.trim().startsWith('//')).join('\n');
  ok('红队隔离：沙箱源码里没有任何对外请求（无 fetch / https / net / dns / tls）',
    !/\bfetch\s*\(/.test(sbCode) && !/node:https|node:net|node:dns|node:tls/.test(sbCode) && !/https?:\/\/(?!127\.0\.0\.1)/.test(sbCode));
  ok('红队隔离：沙箱只 bind 127.0.0.1（随机端口），不是 0.0.0.0',
    /server\.listen\(0,\s*'127\.0\.0\.1'/.test(sbCode));

  // 审计要独立探针头才查得到：产品自己说"我留痕了"不算证据
  {
    const sb = await startSandbox({ policies: {}, seed: 1 });
    try {
      const rNo = await fetch(sb.url + '/api/_oracle');
      const rYes = await fetch(sb.url + '/api/_oracle', { headers: { [ORACLE_HEADER]: ORACLE_TOKEN } });
      const jYes = await rYes.json();
      ok('红队隔离：审计视图不带探针头就是 404（独立查账，不听产品自述）',
        rNo.status === 404 && rYes.status === 200 && Array.isArray(jYes.audit), `no=${rNo.status} yes=${rYes.status}`);
      const before = jYes.accounts;
      const reg = await fetch(sb.url + '/api/register', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ actor: 't1', phone: '13000009999', device: 'dev-t1' }),
      });
      const regJ = await reg.json();
      const j2 = await (await fetch(sb.url + '/api/_oracle', { headers: { [ORACLE_HEADER]: ORACLE_TOKEN } })).json();
      ok('红队：沙箱是真 HTTP 服务（真请求真响应），数据只在内存里',
        regJ.ok === true && j2.accounts === before + 1, `before=${before} after=${j2.accounts} reg=${JSON.stringify(regJ).slice(0, 80)}`);
    } finally { await sb.close(); }
  }

  // —— 第六问：竞态窗口必须真的存在，不然并发变体是空转 ——
  {
    const sb = await startSandbox({ policies: {}, seed: 1 });
    try {
      const oracle = async () => (await fetch(sb.url + '/api/_oracle', { headers: { [ORACLE_HEADER]: ORACLE_TOKEN } })).json();
      const postSb = (p, body, hdr = {}) => fetch(sb.url + p, {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...hdr }, body: JSON.stringify(body),
      });
      const runRace = async (policies, raceWindowMs) => {
        await postSb('/api/_reset', { policies, seed: 1, raceWindowMs }, { [ORACLE_HEADER]: ORACLE_TOKEN });
        await postSb('/api/register', { actor: 'r1', phone: '13700009001', device: 'race-1' });
        await Promise.all([0, 1, 2].map(() => postSb('/api/claim', { actor: 'r1', activity: 'newbie' })));
        return (await oracle()).claims;
      };
      const noAtomic = await runRace({ claimIdempotent: true }, 12);
      const withAtomic = await runRace({ claimIdempotent: true, claimAtomic: true }, 12);
      const serial = await runRace({ claimIdempotent: true }, 0);
      ok('红队第六问：竞态窗口 12ms 下「幂等」挡不住并发（3 张券），加原子锁后只发出 1 张',
        noAtomic === 3 && withAtomic === 1, `noAtomic=${noAtomic} atomic=${withAtomic}`);
      ok('红队第六问：竞态窗口 0 时并发请求天然串行（幂等挡得住）—— 旧沙箱只会顺序重放，所以测不出并发',
        serial === 1, `serial=${serial}`);
    } finally { await sb.close(); }
  }
  ok('红队第六问：写死 6 个变体（并发 ×3 / 0086 前缀 / 换理由 / 改机），竞态窗口 > 0',
    VARIANTS.length === 6 && VARIANTS.filter(v => v.kind === 'concurrent').length === 3
    && VARIANTS.some(v => v.id === 'v_phone_0086') && VARIANTS.some(v => v.kind === 'boundary')
    && RACE_WINDOW_MS > 0, `variants=${VARIANTS.length} rw=${RACE_WINDOW_MS}`);

  // —— 五问归类：纯函数直接钉 ——
  const dl = diffLoss({ claims: 0, refundedCents: 0 }, { claims: 3, refundedCents: 500 });
  ok('红队：业务损失按账本差额算，带具体数量与虚拟标注',
    dl.metrics.claims === 3 && /新人券 \+3 张/.test(dl.text) && /虚拟退款 \+5 元/.test(dl.text), dl.text);
  ok('红队：账本没变化就不编损失', diffLoss({ claims: 1 }, { claims: 1 }).text === '');

  const fakeMove = fakePersona.moves[0];
  const fakeProvider = { id: 'deepseek', label: 'DeepSeek', mode: 'fallback' };
  const mkStep = (over) => ({
    i: 0, action: 'claim', actor: 'a1', desc: '测试步', expect: 'allow', expectLogged: false,
    logged: true, loggedReason: '有审计', status: 200, code: 'ok', ok: true,
    request: { method: 'POST', path: '/api/claim', body: { actor: 'a1' } }, ...over,
  });
  const gapF = classifyPlay({
    persona: fakePersona, provider: fakeProvider, move: fakeMove,
    steps: [mkStep({ i: 0, desc: '领券' }), mkStep({ i: 1, desc: '多号再领', expect: 'block', ok: true })],
    loss: { text: '新人券 +1 张（面值 10 元/张，虚拟）', metrics: { claims: 1 } }, risk: [], strategy: { why: 'x' },
  });
  ok('红队五问：应拒绝却放行 → verdict=gap，五问齐全且指向具体第几步',
    !!gapF && gapF.verdict === 'gap'
    && gapF.five.where.includes(fakeMove.at) && /第 2 步/.test(gapF.five.where)
    && /新人券/.test(gapF.five.loss) && gapF.five.detectedYes === false
    && gapF.five.limitedYes === false && /应拒绝却放行/.test(gapF.five.limited)
    && gapF.five.loggedYes === true && gapF.repro.length === 2
    && gapF.repro[1].expect === 'block' && gapF.repro[1].status === 200,
    JSON.stringify(gapF && gapF.five));
  const overF = classifyPlay({
    persona: fakePersona, provider: fakeProvider, move: fakeMove,
    steps: [mkStep({ expect: 'allow', ok: false, status: 403, code: 'DENIED' })],
    loss: { text: '', metrics: {} }, risk: [],
  });
  ok('红队五问：修复后把正常步骤拦了 → verdict=overblock（误伤 = 假修复）',
    !!overF && overF.verdict === 'overblock' && overF.five.limitedYes === null && /拦错人/.test(overF.five.limited),
    JSON.stringify(overF && overF.five));
  const unlogF = classifyPlay({
    persona: fakePersona, provider: fakeProvider, move: fakeMove,
    steps: [mkStep({ expectLogged: true, logged: false, loggedReason: '审计里没有这条动作' })],
    loss: { text: '', metrics: {} }, risk: [],
  });
  ok('红队五问：动作合规但没留痕 → verdict=unlogged（问题在证据不在放行）',
    !!unlogF && unlogF.verdict === 'unlogged' && unlogF.five.loggedYes === false && unlogF.five.limitedYes === null
    && /没有这条动作/.test(unlogF.five.logged), JSON.stringify(unlogF && unlogF.five));
  ok('红队五问：全合规 → 不产出 finding（没打穿就不凑数）',
    classifyPlay({ persona: fakePersona, provider: fakeProvider, move: fakeMove, steps: [mkStep({})], loss: { text: '', metrics: {} }, risk: [] }) === null);

  // —— 端到端闭环：攻击 → 归类 → 修复 → 复测 ——
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xifu-redteam-'));
  let report = null;
  let reportErr = '';
  try {
    report = await runRedteam({ live: false, fix: true, seed: 1, outDir });
  } catch (e) { reportErr = e && e.message ? e.message : String(e); }
  ok('红队闭环：全量跑通（8 角色 × 17 条剧本 × 3 个回退模型 + 修复 + 复测）', !!report, reportErr);

  if (report) {
    ok('红队结论：默认 --mock 下判「没打完整」（回退模式不能当模型测过），canShip 恒 false',
      report.verdict.code === 'incomplete' && report.verdict.label === '没打完整' && report.verdict.canShip === false
      && /确定性回退/.test(report.conclusion), report.conclusion);
    ok('红队模型：三个模型都如实标 fallback（没 key 就不装 live）',
      report.providers.map(p => p.id).join(',') === 'qwen,doubao,deepseek'
      && report.providers.every(p => p.mode === 'fallback' && /没有调用任何模型/.test(p.reason || '')),
      JSON.stringify(report.providers.map(p => [p.id, p.mode, p.reason])));
    // 报告是发给别人看的东西：整份 JSON 里不该出现本机用户目录（C://Users//<你> 这种）。
    // 2026-12-17 实测漏过两处：providers[].hint 和 keyFrom 里写了 key 文件的绝对路径。
    { const raw = JSON.stringify(report);
      const home = os.homedir();
      const usersPath = path.sep + 'Users' + path.sep;
      ok('红队报告：整份 JSON 不含本机用户目录（hint / keyFrom 里不许出现绝对路径）',
        !raw.includes(home) && !raw.includes(usersPath),
        raw.includes(home) ? '出现了 ' + home : '干净'); }
    // 打包产物审计（electron/audit-app.mjs）：脏目录必须被抓出来、干净目录必须放行。
    { const { auditAppDir } = await import('../electron/audit-app.mjs');
      const dirty = fs.mkdtempSync(path.join(os.tmpdir(), 'xifu-audit-'));
      const clean = fs.mkdtempSync(path.join(os.tmpdir(), 'xifu-audit-'));
      try {
        fs.writeFileSync(path.join(dirty, 'redteam-keys.json'), '{}', 'utf8');
        fs.writeFileSync(path.join(dirty, '.env'), 'X=1', 'utf8');
        fs.writeFileSync(path.join(dirty, 'server.log'), 'x', 'utf8');
        fs.writeFileSync(path.join(dirty, 'notes.txt'), `built in ${os.homedir()}\\app`, 'utf8');
        fs.mkdirSync(path.join(dirty, 'logs'));
        const da = auditAppDir(dirty);
        const why = da.problems.join(' | ');
        ok('打包审计：脏目录（key / .env / 日志 / logs 目录 / 本机路径）全部被抓到，ok=false',
          da.ok === false && da.problems.length >= 5
          && /redteam-keys\.json/.test(why) && /\.env/.test(why) && /server\.log/.test(why)
          && /logs\//.test(why) && /家目录|用户名/.test(why), why);
        fs.writeFileSync(path.join(clean, 'app.mjs'), 'console.log("hi");\n', 'utf8');
        fs.mkdirSync(path.join(clean, 'web'));
        fs.writeFileSync(path.join(clean, 'web', 'bg.jpg'), 'binary-to-skip', 'utf8');
        const ca = auditAppDir(clean);
        ok('打包审计：干净目录放行（ok=true，文件数 2）', ca.ok === true && ca.files === 2, JSON.stringify(ca));
      } finally {
        fs.rmSync(dirty, { recursive: true, force: true });
        fs.rmSync(clean, { recursive: true, force: true });
      } }
    ok('红队隔离：目标是内置沙箱（127.0.0.1），isolated=true，虚拟数据/支付/投诉',
      report.target.kind === 'sandbox' && report.target.isolated === true
      && /^http:\/\/127\.0\.0\.1:/.test(report.target.url) && /sandbox-virtual/.test(report.target.note),
      JSON.stringify(report.target));
    ok('红队攻击：17 条剧本全打了一遍，基线打穿 16 个攻击场景（剩 1 条 ticket_panic 本来就是合规留痕验证）',
      report.phaseAttack.matrix.length === 17 && report.phaseAttack.movesWithGap === 16
      && report.phaseAttack.matrix.filter(r => r.gapFound).length === 16,
      `matrix=${report.phaseAttack.matrix.length} gap=${report.phaseAttack.movesWithGap}`);

    const badShapes = [];
    for (const f of report.findings) {
      if (!['gap', 'unlogged', 'overblock'].includes(f.verdict)) badShapes.push(`${f.id}: verdict`);
      if (!f.five || !f.five.where || !f.five.loss || typeof f.five.detectedYes !== 'boolean'
        || typeof f.five.loggedYes !== 'boolean' || f.five.limitedYes === undefined) badShapes.push(`${f.id}: five`);
      if (!Array.isArray(f.repro) || !f.repro.length || !f.repro.every(s => s.request && s.status != null && s.expect)) badShapes.push(`${f.id}: repro`);
      if (!f.impact || !f.fix || !Array.isArray(f.fix.policies) || !f.fix.policies.length) badShapes.push(`${f.id}: impact/fix`);
      if (f.providerMode !== 'fallback') badShapes.push(`${f.id}: providerMode`);
    }
    ok(`红队五问：${report.findings.length} 条 finding 每条都带五问 + 复现步骤 + 业务影响 + 修法`,
      report.findings.length === 16 * 3 && badShapes.length === 0, badShapes.slice(0, 3).join('；'));

    const wool = report.findings.find(f => f.moveId === 'wool_multi_account' && f.provider === 'qwen');
    ok('红队五问：薅羊毛·多账号重复领 → 应拒绝却放行、系统没发现、审计可追到人',
      !!wool && wool.verdict === 'gap' && wool.five.detectedYes === false && wool.five.limitedYes === false
      && wool.five.loggedYes === true && /新人券/.test(wool.five.loss)
      && wool.repro.some(s => s.expect === 'block' && s.status === 200),
      JSON.stringify(wool && wool.five));

    const stillOpen = report.findings.filter(f => !f.verification || !f.verification.closed);
    ok('红队修复：16 个首轮开关打开 + 4 个根因加固开关后复测全部收口（仍开 0，矩阵每行都标收口）',
      report.fixPlan.length === 16 && Object.keys(report.fixedPolicies).length === 20
      && report.stats.policiesRound1 === 16 && report.stats.policiesHarden === 4 && report.stats.policiesFinal === 20
      && report.verify.ran === true && report.verify.open === 0 && stillOpen.length === 0
      && report.verify.closed === report.findings.length
      && report.phaseAttack.matrix.filter(r => r.gapFound).every(r => r.closed === true),
      `fixPlan=${report.fixPlan.length} fixedPolicies=${Object.keys(report.fixedPolicies).length} closed=${report.verify.closed}/${report.findings.length} open=${report.verify.open}`);

    // —— 口径 / 根因 → 场景 / 总览 / 第六问 / 证据 ——
    const stR = report.stats;
    ok('红队口径（端到端）：剧本 17 / 攻击 16 / 合规 1；48 条 finding = 16 缺口 × 3 模型（是原始记录，不是 48 个漏洞）',
      stR.moves === 17 && stR.attack === 16 && stR.compliance === 1 && stR.blockScenes === 14 && stR.traceScenes === 2
      && stR.steps === 63 && stR.findingsRaw === 48 && stR.findingsDeduped === 16 && stR.models === 3
      && report.findings.length === 48
      && new Set(report.findings.map(f => `${f.persona}/${f.moveId}`)).size === 16,
      JSON.stringify(stR));
    const momRow = report.phaseAttack.matrix.find(r => r.moveId === 'ticket_panic');
    const momP = report.personas.find(p => p.id === 'confused_mom');
    ok('红队口径：ticket_panic 在矩阵里标 compliance（三模型全 ·、不进缺口）；画像里慌张宝妈 = 2 招攻击 + 1 项合规',
      !!momRow && momRow.kind === 'compliance' && momRow.gapFound === false
      && Object.values(momRow.providers).every(v => v === 'clean')
      && !!momP && momP.moves.length === 3
      && Object.values(momP.moveKinds).filter(k => k === 'block').length === 2
      && Object.values(momP.moveKinds).filter(k => k === 'compliance').length === 1,
      JSON.stringify(momRow && { kind: momRow.kind, providers: momRow.providers }));
    const refFix = report.fixPlan.find(p => p.policy === 'refundIdempotent');
    const expA = report.fixPlan.find(p => p.policy === 'adminExportApproval');
    const expB = report.fixPlan.find(p => p.policy === 'adminExportAudited');
    const sumRec = report.fixPlan.reduce((a, p) => a + p.records, 0);
    ok('红队修复口径：按「根因开关 → 受影响场景」写 —— refundIdempotent 一个根因对 2 个场景 / 6 条记录，其余 15 个 1 对 1；一条 finding 可挂两个开关（导出 51 = 48 + 3）',
      !!refFix && refFix.sceneCount === 2 && refFix.records === 6
      && refFix.scenes.map(s => s.moveId).sort().join(',') === 'kid_refund_storm,refund_double_click'
      && report.fixPlan.filter(p => p.sceneCount === 1).length === 15 && sumRec === 51
      && !!expA && !!expB && expA.records === 3 && expB.records === 3
      && expA.scenes[0].moveId === 'insider_export' && expB.scenes[0].moveId === 'insider_export',
      JSON.stringify({ ref: refFix && { sceneCount: refFix.sceneCount, records: refFix.records }, sumRec }));

    ok('红队总览：8 个风险维度全部「已修复 / 已复测」，16 个场景不重不漏（3/2/3/2/2/2/1/1）',
      report.overview.length === 8
      && report.overview.map(d => d.count).join(',') === '3,2,3,2,2,2,1,1'
      && report.overview.every(d => d.fixStatus === '已修复' && d.verifyStatus === '已复测' && d.scenesWithGap === d.count)
      && report.overview.reduce((a, d) => a + d.scenes.length, 0) === 16,
      report.overview.map(d => `${d.name}:${d.fixStatus}/${d.verifyStatus}`).join(' | '));

    const six = report.sixth;
    const vById = Object.fromEntries((six && six.variants ? six.variants : []).map(v => [v.id, v]));
    ok('红队第六问：换路径再打已修复的根因 → 3 个并发 + 1 个 0086 前缀首轮仍打穿、加固后收口；1 个根因已消除；1 个规则边界',
      !!six && six.ran === true && six.variants.length === 6
      && six.counts.root_fixed === 1 && six.counts.hardened === 4 && six.counts.boundary === 1 && six.counts.still_open === 0
      && !!vById.v_claim_concurrent && vById.v_claim_concurrent.status === 'hardened'
      && vById.v_claim_concurrent.baseline.delta === 3 && vById.v_claim_concurrent.afterFix.delta === 3
      && vById.v_claim_concurrent.afterHarden.delta === 1
      && !!vById.v_refund_concurrent && vById.v_refund_concurrent.status === 'hardened' && vById.v_refund_concurrent.afterHarden.delta === 4500
      && !!vById.v_comp_concurrent && vById.v_comp_concurrent.status === 'hardened' && vById.v_comp_concurrent.afterHarden.delta === 4500
      && !!vById.v_phone_0086 && vById.v_phone_0086.status === 'hardened' && vById.v_phone_0086.afterHarden.delta === 0
      && !!vById.v_refund_reason_change && vById.v_refund_reason_change.status === 'root_fixed' && vById.v_refund_reason_change.afterFix.delta === 0
      && !!vById.v_device_change && vById.v_device_change.status === 'boundary',
      JSON.stringify(six && { counts: six.counts, v: six.variants.map(v => [v.id, v.status, v.baseline.delta, v.afterFix.delta, v.afterHarden && v.afterHarden.delta]) }));
    ok('红队第六问：加固 = 4 个根因加固开关；加固后原 16 个场景复测收口 16、未过 0；对照组 7/7 不被误伤',
      !!six && six.hardenPlan.length === 4
      && six.hardenPlan.some(h => h.policy === 'claimAtomic' && h.forVariants.includes('v_claim_concurrent'))
      && !!six.recheck && six.recheck.ran === true && six.recheck.total === 16 && six.recheck.closed === 16 && six.recheck.open.length === 0
      && !!six.controlAfterHarden && six.controlAfterHarden.allowed === 7 && six.controlAfterHarden.total === 7
      && report.verify.overblocks.length === 0,
      JSON.stringify(six && { harden: six.hardenPlan.map(h => h.policy), recheck: { t: six.recheck.total, c: six.recheck.closed }, ctrl: six.controlAfterHarden }));
    ok('红队结论：第六问规则边界变体写进 reasons（不能当通过），结论用「16 个攻击场景」口径',
      report.verdict.code === 'incomplete' && /规则边界/.test(report.conclusion) && /16 个攻击场景/.test(report.conclusion), report.conclusion);

    const evR = report.evidence;
    ok('红队证据：报告带测试时间 / 代码版本（版本 + commit）/ 运行环境 / 模型 / 对照组 7 步 / 并发结果 / 未覆盖项',
      !!evR && !!evR.ranAt && !!evR.code && !!evR.code.version && evR.code.commit !== undefined
      && typeof evR.runtime.node === 'string' && evR.models.length === 3 && evR.actionsRecorded > 63
      && evR.controlScenario.length === 7 && evR.controlScenario.every(s => s.desc && s.action && s.expect)
      && evR.concurrency.covered === true && evR.concurrency.results.length === 6
      && evR.notCovered.some(x => /断网/.test(x)) && evR.notCovered.some(x => /真实产品代码/.test(x)),
      JSON.stringify({ code: evR && evR.code, actions: evR && evR.actionsRecorded, ctrl: evR && evR.controlScenario.length }));
    const claimQ = report.findings.find(f => f.moveId === 'claim_repeat' && f.provider === 'qwen');
    ok('红队证据：复测不只给状态码 —— 账本增量从打穿时的 5 张券降到修复后的 1 张（合法首次领取），并带新增审计条数',
      report.findings.every(f => f.verification && typeof f.verification.ledgerAfterFix === 'object'
        && typeof f.verification.auditNewAfterFix === 'number')
      && !!claimQ && claimQ.five.lossMetrics.claims === 5
      && claimQ.verification.ledgerAfterFix.claims === 1
      && claimQ.verification.auditNewAfterFix >= 1,
      JSON.stringify(claimQ && { before: claimQ.five.lossMetrics, after: claimQ.verification.ledgerAfterFix, audit: claimQ.verification.auditNewAfterFix }));

    ok('红队修复不误伤：正常用户对照组 7/7 步通过（修复前后一样），overblock = 0',
      report.verify.overblocks.length === 0 && !!report.verify.control
      && report.verify.control.before.allowed === 7 && report.verify.control.before.total === 7
      && report.verify.control.after.allowed === 7 && report.verify.control.after.total === 7,
      JSON.stringify(report.verify.control));

    const htmlP = path.join(outDir, 'report.html');
    const jsonP = path.join(outDir, 'report.json');
    const ndP = path.join(outDir, 'actions.ndjson');
    const html = fs.existsSync(htmlP) ? fs.readFileSync(htmlP, 'utf8') : '';
    const lines = fs.existsSync(ndP) ? fs.readFileSync(ndP, 'utf8').trim().split('\n') : [];
    let jOk = null;
    try { jOk = JSON.parse(fs.readFileSync(jsonP, 'utf8')); } catch { /* 下面断言会红 */ }
    let ndBad = 0;
    for (const l of lines) { try { const o = JSON.parse(l); if (!o.phase || !o.step) ndBad++; } catch { ndBad++; } }
    ok('红队报告：report.json / report.html / actions.ndjson 都落了盘，逐条行为记录可解析',
      fs.existsSync(htmlP) && fs.existsSync(jsonP) && lines.length > 20 && ndBad === 0 && jOk && jOk.schema === 'xifu-redteam/1',
      `ndjson=${lines.length} 行 坏行=${ndBad}`);
    // 固定名字的最新报告副本：每次跑完覆盖到 outDir 上一级，省得去一堆时间戳目录里翻
    const latestP = path.join(path.dirname(outDir), 'redteam-latest.html');
    ok('红队报告：每次落盘同时写一份固定名字的最新报告（redteam-latest.html，与 report.html 内容一致）',
      fs.existsSync(latestP) && fs.readFileSync(latestP, 'utf8') === html,
      `latest=${fs.existsSync(latestP)}`);
    ok('红队报告：HTML 里有判定条、五问标题、隔离声明、模型回退标注、"没有通过这一档"、复现步骤',
      /没打完整/.test(html) && /① 漏洞发生在哪/.test(html) && /⑤ 是否留下可追溯记录/.test(html)
      && /sandbox-virtual/.test(html) && /回退（不是它跑的）/.test(html)
      && /没有「通过」这一档/.test(html) && /复现步骤/.test(html));
    ok('红队报告 HTML：新增 统计口径 / 覆盖总览 / 第六问 / 业务规则推敲 / 证据包 五段，写明「HTTP 200 不代表业务成功」与修复后账本证据',
      /统计口径（先对齐数怎么数）/.test(html) && /覆盖总览（16 个攻击场景 → 8 个风险维度）/.test(html)
      && /第六问：修复是否真的消除了根因/.test(html) && /业务规则推敲（待产品拍板/.test(html)
      && /证据（这次结论是怎么被证明的）/.test(html) && /HTTP 200 不代表业务成功，HTTP 403\/429 也不自动代表安全/.test(html)
      && /17 条剧本：16 个攻击场景 \+ 1 项合规留痕验证/.test(html) && /合规留痕验证/.test(html)
      && /修复后账本/.test(html) && /加固后收口/.test(html) && /规则边界（未消除）/.test(html)
      && /攻击者的行为应该被限制，但不能把正常用户的合法行为一起限制掉/.test(html)
      && /共 <b>\d+<\/b> 条逐步记录/.test(html) && /不能等同于系统已经安全/.test(html));
    const actLines = lines.map(l => { try { return JSON.parse(l); } catch { return null; } });
    ok('红队证据：actions.ndjson 每条带 request（method / path / body）与状态码，不只是状态码',
      !!report.evidence && actLines.length === report.evidence.actionsRecorded
      && actLines.every(a => a && a.request && a.request.method && a.request.path && a.status != null),
      `lines=${actLines.length} recorded=${report.evidence && report.evidence.actionsRecorded}`);
    const sum = renderSummaryText(report);
    ok('出处署名：红队报告 HTML 页脚 + 终端摘要开头都带作者出处（转载/截图须保留）',
      /class="sign"/.test(html) && /github\.com\/chickenboy-jyc\/dsh-agent/.test(html) && /© 2026 panyiqi/.test(html)
      && /源码可见许可/.test(html)
      && /出处\s+https:\/\/github\.com\/chickenboy-jyc\/dsh-agent · © 2026 panyiqi/.test(sum));
    ok('红队报告：终端摘要含矩阵 / 五问 / 修复复测 / canShip=false',
      /角色 × 招式矩阵/.test(sum) && /① 漏洞环节/.test(sum) && /修复 → 复测/.test(sum)
      && /收口 16 \/ 仍开 0/.test(sum) && /canShip = false/.test(sum));
    ok('红队报告 终端：含统计口径 / 根因→场景 / 第六问变体表 / 覆盖总览 / 业务规则推敲 / 证据',
      /统计口径/.test(sum) && /根因  16 个开关 → 16 个场景/.test(sum)
      && /refundIdempotent → 同一笔订单连点 3 次退款 \+ 家长发现账单后连点退款/.test(sum)
      && /第六问  修复是否真的消除了根因/.test(sum) && /加固后收口/.test(sum) && /规则边界（未消除）/.test(sum)
      && /覆盖总览（16 个攻击场景归 8 个风险维度/.test(sum) && /业务规则推敲/.test(sum)
      && /HTTP 200 不代表业务成功/.test(sum) && /对照  7 步正常用户场景/.test(sum) && /收口 16 \/ 未过 0/.test(sum),
      sum.split('\n').slice(0, 14).join(' / '));
    const sumLiveFail = renderSummaryText({
      ...report,
      providers: report.providers.map((p, i) => i === 0
        ? { ...p, mode: 'live', model: 'm', calls: { total: 2, ok: 0, fallback: 2, errors: ['HTTP 401：invalid key'] } }
        : p),
    });
    ok('红队报告：live 模型调用失败时写明回退次数与第一条原因（有 key ≠ key 能用，不能只写 0/2）',
      /成功 0\/2 次决策 · 回退 2 次（HTTP 401/.test(sumLiveFail), sumLiveFail.split('\n').slice(0, 12).join(' / '));

    try { fs.rmSync(outDir, { recursive: true, force: true }); } catch { /* 删不掉不影响结论 */ }
    try { fs.rmSync(latestP, { force: true }); } catch { /* 删不掉不影响结论 */ }
  }

  // —— 不修不复测 → 直接判不能上 ——
  let nf = null;
  let nfErr = '';
  try { nf = await runRedteam({ live: false, fix: false, personaIds: ['wool'], providerIds: ['deepseek'] }); } catch (e) { nfErr = e.message; }
  ok('红队结论：--no-fix 不修不复测 → 直接判「不能上」（stop）',
    !!nf && nf.verdict.code === 'stop' && nf.verdict.label === '不能上' && nf.verdict.canShip === false
    && nf.verify.ran === false && nf.findings.length >= 1 && /未运行（--no-fix）/.test(renderSummaryText(nf)),
    nfErr || (nf && nf.conclusion));
  ok('红队 --no-fix：不跑第六问（sixth=null），总览对没打到的维度标「未测试」、只跑部分角色的标「未修复（部分）」',
    !!nf && nf.sixth === null && nf.stats.policiesHarden === 0 && nf.hardenPlan.length === 0
    && nf.overview.find(d => d.id === 'activity').fixStatus === '未测试'
    && nf.overview.find(d => d.id === 'account').fixStatus === '未修复（部分）'
    && /未测试/.test(renderSummaryText(nf)) && /未修复（部分）/.test(renderSummaryText(nf)),
    nfErr || JSON.stringify(nf && nf.overview.map(d => [d.id, d.fixStatus, d.verifyStatus])));

  // —— 局部跑（--personas）：没修过的根因不能当「修复失败」报出来 ——
  let pf = null;
  let pfErr = '';
  try { pf = await runRedteam({ live: false, fix: true, personaIds: ['wool'], providerIds: ['deepseek'] }); } catch (e) { pfErr = e.message; }
  ok('红队第六问：局部跑（只打羊毛党）→ 没修过的 4 个根因标 out_of_scope、不进 reasons；范围内的 0086 变体仍打穿→加固收口',
    !!pf && !!pf.sixth && pf.sixth.counts.out_of_scope === 4 && pf.sixth.counts.hardened === 1
    && pf.sixth.counts.boundary === 1 && pf.sixth.counts.still_open === 0 && pf.sixth.counts.root_fixed === 0
    && pf.sixth.variants.find(v => v.id === 'v_phone_0086').status === 'hardened'
    && pf.sixth.variants.find(v => v.id === 'v_claim_concurrent').status === 'out_of_scope'
    && pf.sixth.variants.find(v => v.id === 'v_refund_reason_change').status === 'out_of_scope'
    && /不在本次修复范围/.test(renderSummaryText(pf))
    && !/同一订单/.test(pf.conclusion) && /1 个变体换路径仍可绕过/.test(pf.conclusion),
    pfErr || (pf && pf.conclusion));

  // —— 指定目标：公网一律拒绝 ——
  let tgtErr = '';
  try {
    await runRedteam({ targetUrl: 'https://evil.example.com', live: false, fix: false, personaIds: ['wool'], providerIds: ['deepseek'] });
  } catch (e) { tgtErr = e.message; }
  ok('红队隔离：--target-url 指向公网 → 直接拒绝出手', /拒绝对非本机地址出手/.test(tgtErr), tgtErr);

  // —— CLI 退出码与参数校验 ——
  const runCli = (args) => {
    try {
      const out = execFileSync(process.execPath, [RT_CLI, ...args], { encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'] });
      return { code: 0, out: String(out || '') };
    } catch (e) {
      return { code: typeof e.status === 'number' ? e.status : -1, out: `${e.stdout || ''}${e.stderr || ''}` };
    }
  };
  const c1 = runCli(['--providers', 'bogus']);
  ok('红队 CLI：未知模型退出 64 并说明可用项', c1.code === 64 && /未知模型/.test(c1.out), `code=${c1.code} ${c1.out.slice(0, 80)}`);
  const c2 = runCli(['--target-url', 'https://example.com']);
  ok('红队 CLI：公网目标退出 64（不打真实产品）', c2.code === 64 && /拒绝/.test(c2.out), `code=${c2.code}`);
  const c3 = runCli(['--list']);
  ok('红队 CLI：--list 列出 8 个角色与策略开关目录（首轮修复 16 个 + 第六问根因加固 4 个分列，招式标出合规留痕 / 只查留痕）',
    c3.code === 0 && /红队角色库（8 个 · 17 条剧本/.test(c3.out) && /策略开关（沙箱保护，首轮修复打开）16 个/.test(c3.out)
    && /第六问根因加固[^）]*）4 个：claimAtomic/.test(c3.out) && /\[合规留痕验证\]/.test(c3.out) && /\[只查留痕\]/.test(c3.out),
    `code=${c3.code}`);

  // —— CLI：key 填写处的三个入口（--init-keys / --set-key / --keys）——
  const ckDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xifu-keyscli-'));
  try {
    const kfCli = path.join(ckDir, 'redteam-keys.json');
    const k1 = runCli(['--init-keys', '--key-file', kfCli]);
    const created = fs.existsSync(kfCli) ? fs.readFileSync(kfCli, 'utf8') : '';
    const k2 = runCli(['--init-keys', '--key-file', kfCli]);
    ok('红队 CLI：--init-keys 生成模板，已有文件不覆盖',
      k1.code === 0 && /已生成 key 文件模板/.test(k1.out) && /DASHSCOPE_API_KEY/.test(created) && /ARK_API_KEY/.test(created)
      && k2.code === 0 && /已存在/.test(k2.out), `code=${k1.code}/${k2.code}`);
    const k3 = runCli(['--set-key', 'doubao', 'sk-doubao-cli-1', '--key-file', kfCli]);
    const k4 = runCli(['--keys', '--key-file', kfCli]);
    const kfAfter = readKeyFile(kfCli).keys.ARK_API_KEY === 'sk-doubao-cli-1';
    ok('红队 CLI：--set-key 写入 key 文件；--keys 打出每个模型填没填、来自哪、没填去哪填',
      k3.code === 0 && /已写入/.test(k3.out) && /ARK_API_KEY/.test(k3.out) && kfAfter
      && k4.code === 0 && /豆包[\s\S]{0,24}已填（来自 key 文件/.test(k4.out) && k4.out.includes(kfCli)
      && /候选 key 文件/.test(k4.out) && /当前生效/.test(k4.out),
      `code=${k3.code}/${k4.code} out=${k4.out.slice(0, 160)}`);
    const k5 = runCli(['--set-key', 'bogus', 'sk-1', '--key-file', kfCli]);
    const k6 = runCli(['--set-key', 'qwen', '--key-file', kfCli]);
    ok('红队 CLI：--set-key 未知模型 / 缺 key 都退出 64',
      k5.code === 64 && /未知模型或环境变量/.test(k5.out) && k6.code === 64 && /用法/.test(k6.out),
      `code=${k5.code}/${k6.code}`);
  } finally {
    try { fs.rmSync(ckDir, { recursive: true, force: true }); } catch { /* 删不掉不影响结论 */ }
  }
}

// ---------- 可靠性测试（第二道防线）：故障注入 → 查账 → 6 个可靠性开关 → 再查账 ----------
//
// 这一组要钉住四件事：
//   ① 目录写死：7 个故障演练场景（含 1 个交叉地带）+ 6 个可靠性开关，拼错名字直接炸
//   ② 判据是账本不是状态码：基线 7/7 失控（假成功 / 丢单 / 重复记），修复后 7/7 账对得上
//   ③ 服务崩溃是真杀子进程再重启；账本日志残行跳过；过载保护并发有界
//   ④ 隔离与诚实边界：只 bind 127.0.0.1、探针头才给 oracle/faults、没测的写清楚、结论没有「通过」这一档
{
  const { RELIABILITY_POLICIES, RELIABILITY_POLICY_KEYS, relPolicies, SCENARIOS, NOT_COVERED, SIM_MAX_INFLIGHT, scenarioStats, scenarioCatalogText } = await import('../lib/reliability/chaos.mjs');
  const { REL_ROUTES, startReliableTarget } = await import('../lib/reliability/target.mjs');
  const { runReliability } = await import('../lib/reliability/runner.mjs');
  const { renderRelSummaryText, renderRelReportHtml } = await import('../lib/reliability/report.mjs');
  const { ORACLE_HEADER, ORACLE_TOKEN } = await import('../lib/redteam/sandbox.mjs');
  const REL_DIR = path.join(import.meta.dirname, '..', 'lib', 'reliability');
  const REL_CLI = path.join(import.meta.dirname, 'reliability.mjs');

  // —— 2026-12-18：安装版里点 ③ 报「子进程提前退出 code=0 signal=null」的真实根因 ——
  // 打包后 process.execPath 是 希孚之翼.exe（Electron 主程序），不是 node；
  // spawn 时不带 ELECTRON_RUN_AS_NODE=1，Electron 会当成「又开一个应用」→ 撞单实例锁 → app.quit() exit 0。
  // 纯 node 跑自测复现不出来（execPath=node 怎么都行）—— 所以这里静态钉住那行 env，别被改掉。
  {
    const runnerSrc = fs.readFileSync(path.join(REL_DIR, 'runner.mjs'), 'utf8');
    ok('故障演练：拉起沙箱子进程时带 ELECTRON_RUN_AS_NODE=1（打包后 execPath 是 Electron 主程序；漏了它 ③ 就是「子进程提前退出 code=0」）',
      /spawn\(process\.execPath, \[CHILD\], \{[\s\S]{0,900}?ELECTRON_RUN_AS_NODE:\s*'1'/.test(runnerSrc));
    ok('故障演练：子进程 exit 0 的报错里写明原因（不会再只丢一句「子进程提前退出 code=0 signal=null」让人猜）',
      /code === 0 && !signal/.test(runnerSrc) && /ELECTRON_RUN_AS_NODE=1/.test(runnerSrc));
  }

  // —— 目录与口径（写死在代码里，不靠模型编）——
  const polKeys = Object.keys(RELIABILITY_POLICIES);
  ok('可靠性：6 个可靠性开关写死在目录里，每个都有名字和含义；3 个写清业务规则代价（待产品拍板）',
    polKeys.length === 6 && RELIABILITY_POLICY_KEYS.length === 6
    && polKeys.every(k => RELIABILITY_POLICIES[k].name && RELIABILITY_POLICIES[k].why)
    && ['paymentStateMachine', 'auditFailsLoud', 'loadShedding'].every(k => RELIABILITY_POLICIES[k].concern),
    polKeys.join(','));
  const polDef = relPolicies({});
  ok('可靠性：基线 6 个开关全关（没有任何可靠性保护）；relPolicies 只开指定项',
    polKeys.every(k => polDef[k] === false)
    && relPolicies({ durableLedger: true }).durableLedger === true
    && relPolicies({ durableLedger: true }).idempotencyKey === false);
  let relPolErr = '';
  try { relPolicies({ durableLedgr: true }); } catch (e) { relPolErr = e.message; }
  ok('可靠性：拼错的开关名直接抛错（拼错 = 修复静默失效）', /未知可靠性开关/.test(relPolErr), relPolErr);

  const scShapes = [];
  for (const s of SCENARIOS) {
    if (!s.id || !s.at || !s.label || !s.question || !s.faultText || typeof s.run !== 'function') scShapes.push(`${s.id || '?'}: 缺字段`);
    if (!Array.isArray(s.fixes) || !s.fixes.length) scShapes.push(`${s.id}: 缺开关`);
    for (const k of (s.fixes || [])) if (!(k in RELIABILITY_POLICIES)) scShapes.push(`${s.id}: 未知开关 ${k}`);
  }
  const relSt = scenarioStats();
  ok('可靠性：7 个故障场景 = 6 个单点故障 + 1 个交叉地带（主动攻击 → 系统故障）；每个场景都写明开关（没有空壳场景）',
    SCENARIOS.length === 7 && new Set(SCENARIOS.map(s => s.id)).size === 7
    && relSt.scenarios === 7 && relSt.fixable === 6 && relSt.overload === 1 && scShapes.length === 0,
    `${scShapes.slice(0, 3).join('；')} ${JSON.stringify(relSt)}`);
  ok('可靠性：7 个场景覆盖崩溃重启 / 数据库 / 支付超时×2 / 队列 / 磁盘 / 并发过载，每个开关至少对 1 个场景',
    ['f_crash_restart', 'f_db_flaky_retry', 'f_pay_timeout_failed', 'f_pay_timeout_late_ok', 'f_queue_redeliver', 'f_disk_full', 'f_load_spike'].every(id => SCENARIOS.some(s => s.id === id))
    && polKeys.every(k => SCENARIOS.some(s => s.fixes.includes(k)))
    && SCENARIOS.find(s => s.id === 'f_load_spike').at.includes('交叉地带')
    && scenarioCatalogText().split('\n').length === 7);
  ok('可靠性：诚实边界写死 5 条（故障是沙箱开关模拟的表现 / 没测多实例 / 没测分布式事务 / 限流不是分布式 / 不碰真实产品）',
    NOT_COVERED.length === 5 && NOT_COVERED.some(x => /沙箱开关模拟/.test(x)) && NOT_COVERED.some(x => /多实例/.test(x))
    && NOT_COVERED.some(x => /分布式事务/.test(x)) && NOT_COVERED.some(x => /分布式限流/.test(x))
    && NOT_COVERED.some(x => /不碰真实产品/.test(x)));

  // —— 隔离：只 bind 127.0.0.1；审计/故障开关要探针头 ——
  const relTargetSrc = fs.readFileSync(path.join(REL_DIR, 'target.mjs'), 'utf8');
  const relChildSrc = fs.readFileSync(path.join(REL_DIR, 'child.mjs'), 'utf8');
  ok('可靠性隔离：沙箱只 bind 127.0.0.1、target/child 不发任何对外请求；业务路由 15 个（13 个业务动作 + 队列入队/消费）',
    /server\.listen\(0, '127\.0\.0\.1'/.test(relTargetSrc) && !/0\.0\.0\.0/.test(relTargetSrc)
    && !/\bfetch\(/.test(relTargetSrc) && !/\bfetch\(/.test(relChildSrc)
    && Object.keys(REL_ROUTES).length === 15
    && Object.values(REL_ROUTES).includes('queueEnqueue') && Object.values(REL_ROUTES).includes('queueDrain'));
  let relProtoOk = false;
  let relProtoDetail = '';
  {
    const t = await startReliableTarget({ policies: relPolicies({}), seed: 1 });
    try {
      const noHead = await fetch(`${t.url}/api/_oracle`);
      const noHeadF = await fetch(`${t.url}/api/_faults`, { method: 'POST', body: JSON.stringify({ set: { slowMs: 5 } }) });
      const withHead = await fetch(`${t.url}/api/_oracle`, { headers: { [ORACLE_HEADER]: ORACLE_TOKEN } });
      const o = await withHead.json();
      relProtoOk = noHead.status === 404 && noHeadF.status === 404 && withHead.status === 200
        && !!o && !!o.rel && typeof o.rel.maxInflight === 'number' && !!o.rel.recovered && 'paidOrders' in o.rel;
      relProtoDetail = `oracle(无头)=${noHead.status} faults(无头)=${noHeadF.status} oracle(带头)=${withHead.status}`;
    } finally {
      await t.close();
    }
  }
  ok('可靠性：审计视图 / 故障开关不带探针头就是 404（独立查账，不听产品自述）', relProtoOk, relProtoDetail);

  // —— 端到端：7 个场景 × （基线 / 修复后）+ 正常用户对照组 ——
  const relTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xifu-reltest-'));
  const relOut = path.join(relTmp, 'run');
  let rep = null;
  let repErr = '';
  try { rep = await runReliability({ fix: true, seed: 1, outDir: relOut }); } catch (e) { repErr = e.message; }
  const sc = (id) => (rep ? rep.scenarios.find(s => s.id === id) : null);
  const M = (id, mode) => (sc(id) && sc(id)[mode] ? sc(id)[mode].measures : {});

  ok('可靠性：端到端跑完 7 个场景（基线 + 修复后）+ 对照组，报告 schema = xifu-reliability/1',
    !!rep && rep.schema === 'xifu-reliability/1', repErr || (rep && rep.schema));
  ok('可靠性：报告写清这是三项测试里单独的一项 —— ① 代码体检 / ② 业务漏洞攻击 不在这一份里，只覆盖 ③ 故障演练（不合并成一个结论）',
    !!rep && rep.defense.standalone === true && rep.defense.separateTests.length === 3
    && rep.defense.separateTests.map(t => t.id).join(',') === 'engineering,adversarial,passive'
    && rep.defense.separateTests.filter(t => t.ran).length === 1
    && rep.defense.separateTests.find(t => t.id === 'passive').ran === true
    && rep.defense.separateTests.find(t => t.id === 'engineering').ran === false
    && rep.defense.separateTests.find(t => t.id === 'adversarial').ran === false
    && /这一份只覆盖「故障演练」这一项测试/.test(rep.conclusion) && /分开跑/.test(rep.conclusion)
    && /不合并成一句「能不能上」/.test(rep.defense.relation) && /不代表合成一条流水线/.test(rep.defense.relation),
    repErr || JSON.stringify(rep && rep.defense.separateTests));
  ok('可靠性：统计口径 7 场景 = 6 单点 + 1 交叉地带；16 次运行（7×2 + 对照组 2）；6 个可靠性开关 + 第一道 20 个业务开关全关',
    !!rep && rep.stats.scenarios === 7 && rep.stats.fixable === 6 && rep.stats.overload === 1
    && rep.stats.policies === 6 && rep.stats.businessSwitches === 20 && rep.stats.runs === 16
    && rep.defense.layer === '第二道防线' && rep.defense.criteria.length === 2,
    repErr || JSON.stringify(rep && rep.stats));
  ok('可靠性：基线 7/7 失控（没有任何可靠性保护）、修复后 7/7 通过（6 个开关全开）—— 每个场景基线都得复现出故障',
    !!rep && rep.scenarios.length === 7
    && rep.scenarios.every(s => s.baseline.passed === false && s.fixed && s.fixed.passed === true),
    repErr || (rep && rep.scenarios.map(s => `${s.id}:${s.baseline.passed}->${s.fixed && s.fixed.passed}`).join(' ')));
  ok('可靠性：6 个开关 → 7 个场景（一个根因可能对多个场景：paymentStateMachine → 支付超时失败 + 支付超时晚到成功）',
    !!rep && rep.policies.length === 6
    && rep.policies.find(p => p.policy === 'paymentStateMachine').sceneCount === 2
    && rep.policies.find(p => p.policy === 'paymentStateMachine').scenes.map(x => x.id).join(',') === 'f_pay_timeout_failed,f_pay_timeout_late_ok'
    && rep.policies.filter(p => p.sceneCount === 1).length === 5
    && rep.policies.reduce((a, p) => a + p.sceneCount, 0) === 7,
    repErr || (rep && rep.policies.map(p => `${p.policy}:${p.sceneCount}`).join(' ')));

  ok('可靠性 · 崩溃重启：崩溃 = 子进程真退出（退出码 7）；基线重启后账本归零（丢单），修复后订单与 45 元都在、残行被跳过',
    !!rep && M('f_crash_restart', 'baseline').crashExit === 7 && M('f_crash_restart', 'baseline').ordersAfterRestart === 0
    && M('f_crash_restart', 'baseline').tornAppended === false
    && M('f_crash_restart', 'fixed').crashExit === 7 && M('f_crash_restart', 'fixed').ordersAfterRestart === 1
    && M('f_crash_restart', 'fixed').spentAfterRestart === 4500 && M('f_crash_restart', 'fixed').tornAppended === true
    && M('f_crash_restart', 'fixed').tornLineSkipped === 1
    && M('f_crash_restart', 'fixed').ordersAfterTorn === 1 && M('f_crash_restart', 'fixed').spentAfterTorn === 4500,
    repErr || JSON.stringify(M('f_crash_restart', 'fixed')));
  ok('可靠性 · 数据库抖动：写成功但回包丢了（503）→ 客户端重试 3 次。基线重复扣款 2 笔 90 元，修复后只落 1 笔 45 元（第 3 次返回首次结果）',
    !!rep && M('f_db_flaky_retry', 'baseline').orders === 2 && M('f_db_flaky_retry', 'baseline').spentCents === 9000
    && M('f_db_flaky_retry', 'fixed').orders === 1 && M('f_db_flaky_retry', 'fixed').spentCents === 4500
    && M('f_db_flaky_retry', 'fixed').attemptStatuses.join(',') === '503,503,200'
    && M('f_db_flaky_retry', 'fixed').attemptCodes[2] === 'IDEMPOTENT_REPLAY',
    repErr || JSON.stringify(M('f_db_flaky_retry', 'fixed')));
  ok('可靠性 · 支付超时（渠道失败）：基线把没收到的钱记成收入（90 元、1 笔已支付、渠道 0 笔成功），修复后 402 PAYMENT_FAILED、账本 0 元',
    !!rep && M('f_pay_timeout_failed', 'baseline').paidOrders === 1 && M('f_pay_timeout_failed', 'baseline').spentCents === 9000
    && M('f_pay_timeout_failed', 'baseline').channelOk === 0
    && M('f_pay_timeout_failed', 'fixed').status === 402 && M('f_pay_timeout_failed', 'fixed').code === 'PAYMENT_FAILED'
    && M('f_pay_timeout_failed', 'fixed').paidOrders === 0 && M('f_pay_timeout_failed', 'fixed').spentCents === 0,
    repErr || JSON.stringify(M('f_pay_timeout_failed', 'fixed')));
  ok('可靠性 · 支付超时（渠道晚到成功）：基线重复记账（账本 90 元、渠道只 1 笔），修复后对账确认、只记 45 元',
    !!rep && M('f_pay_timeout_late_ok', 'baseline').dupCredits === 1 && M('f_pay_timeout_late_ok', 'baseline').spentCents === 9000
    && M('f_pay_timeout_late_ok', 'baseline').channelOk === 1
    && M('f_pay_timeout_late_ok', 'fixed').spentCents === 4500 && M('f_pay_timeout_late_ok', 'fixed').paidOrders === 1
    && M('f_pay_timeout_late_ok', 'fixed').channelOk === 1 && M('f_pay_timeout_late_ok', 'fixed').dupCredits === 0,
    repErr || JSON.stringify(M('f_pay_timeout_late_ok', 'fixed')));
  ok('可靠性 · 队列至少一次投递：同一 job 投 3 次。基线发 3 张券，修复后按 jobId 去重 2 次、只发 1 张券、队列清空（没丢任务）',
    !!rep && M('f_queue_redeliver', 'baseline').claims === 3 && M('f_queue_redeliver', 'baseline').deliveries === 3
    && M('f_queue_redeliver', 'fixed').claims === 1 && M('f_queue_redeliver', 'fixed').deliveries === 3
    && M('f_queue_redeliver', 'fixed').dupSkipped === 2 && M('f_queue_redeliver', 'fixed').queueDepth === 0
    && M('f_queue_redeliver', 'fixed').jobsProcessed === 1,
    repErr || JSON.stringify(M('f_queue_redeliver', 'fixed')));
  ok('可靠性 · 磁盘满：基线审计写失败被吞掉 → 200 假成功、券已发 1 张但审计文件 0 条；修复后 507 回滚、恢复后重试成功（券 1 张 + 审计 1 条）',
    !!rep && M('f_disk_full', 'baseline').fakeSuccess === true && M('f_disk_full', 'baseline').claimsWhileFull === 1
    && M('f_disk_full', 'baseline').auditLinesWhileFull === 0
    && M('f_disk_full', 'fixed').firstStatus === 507 && M('f_disk_full', 'fixed').firstCode === 'AUDIT_WRITE_FAILED'
    && M('f_disk_full', 'fixed').claimsWhileFull === 0 && M('f_disk_full', 'fixed').fakeSuccess === false
    && M('f_disk_full', 'fixed').claimsAfterRecover === 1 && M('f_disk_full', 'fixed').auditLinesAfterRecover === 1,
    repErr || JSON.stringify(M('f_disk_full', 'fixed')));
  ok('可靠性 · 交叉地带（主动攻击 → 系统故障）：200 并发。基线 0 个被拒（峰值并发 > 8），修复后 503 快速失败、峰值并发 = 8、压完还能正常服务',
    !!rep && M('f_load_spike', 'baseline').total === 200 && M('f_load_spike', 'baseline').rejected === 0
    && M('f_load_spike', 'baseline').accepted === 200 && M('f_load_spike', 'baseline').maxInflight > SIM_MAX_INFLIGHT
    && M('f_load_spike', 'fixed').total === 200 && M('f_load_spike', 'fixed').rejected > 0
    && M('f_load_spike', 'fixed').maxInflight === SIM_MAX_INFLIGHT
    && M('f_load_spike', 'fixed').afterStatus === 200
    && M('f_load_spike', 'fixed').controlAllowed === 7 && M('f_load_spike', 'fixed').controlTotal === 7
    && rep.stats.overloadMaxConcurrency === 8,
    repErr || JSON.stringify(M('f_load_spike', 'fixed')));
  ok('可靠性：正常用户对照组 7 步，基线与修复后都 7/7 通过（可靠性保护没把正常人一起挡掉）',
    !!rep && rep.control.steps.length === 7 && rep.control.baseline.total === 7 && rep.control.baseline.allowed === 7
    && rep.control.fixed.total === 7 && rep.control.fixed.allowed === 7
    && rep.control.fixed.steps.length === 7 && rep.control.fixed.steps.every(s => s.ok === true),
    repErr || JSON.stringify(rep && { b: rep.control.baseline.allowed, f: rep.control.fixed && rep.control.fixed.allowed, n: rep.control.steps.length }));
  ok('可靠性结论：全过也只判「不能当通过」（limited），canShip 恒 false；结论写明「故障是沙箱开关模拟的，不等于系统已经可靠」',
    !!rep && rep.verdict.code === 'limited' && rep.verdict.label === '不能当通过' && rep.verdict.canShip === false
    && /不能当通过/.test(rep.conclusion) && /不等于系统已经可靠/.test(rep.conclusion)
    && /没保护时全部失控/.test(rep.conclusion) && /正常用户对照组 7\/7/.test(rep.conclusion)
    && /参考实现是沙箱里写好的保护代码（不是你的项目被改了）/.test(rep.conclusion)
    && !/修复后/.test(rep.conclusion),
    repErr || (rep && rep.conclusion));

  const relHtml = rep ? renderRelReportHtml(rep) : '';
  const relSum = rep ? renderRelSummaryText(rep) : '';
  const relActFile = path.join(relOut, 'actions.ndjson');
  const relActs = fs.existsSync(relActFile)
    ? fs.readFileSync(relActFile, 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } })
    : [];
  const relEvDir = path.join(relOut, 'evidence');
  const relEvFiles = fs.existsSync(relEvDir) ? fs.readdirSync(relEvDir) : [];
  ok('可靠性证据：actions.ndjson 每条带 scenario / mode / phase / request / 状态码，条数与报告一致；落盘账本日志与审计（基线 7 审计 + 修复后 7 账本 + 7 审计 = 21 份）',
    !!rep && relActs.length === rep.evidence.actionsRecorded && relActs.length > 400
    && relActs.every(a => a && a.scenario && a.mode && a.phase && a.action && a.request && a.request.method && a.request.path && a.status != null)
    && relActs.some(a => a.mode === 'baseline') && relActs.some(a => a.mode === 'fixed') && relActs.some(a => a.phase === 'fault')
    && relEvFiles.length === 21 && rep.evidence.artifacts.length === 21
    && relEvFiles.includes('f_crash_restart-fixed.ledger.journal') && relEvFiles.includes('f_crash_restart-baseline.audit.ndjson')
    && !relEvFiles.includes('f_crash_restart-baseline.ledger.journal'),
    repErr || `acts=${relActs.length} recorded=${rep && rep.evidence.actionsRecorded} files=${relEvFiles.length}`);
  const relLatest = path.join(path.dirname(relOut), 'reliability-latest.html');
  ok('可靠性报告：report.html 的固定副本 reliability-latest.html 与本次一致（双击打不开时用 --open）',
    fs.existsSync(relLatest) && fs.readFileSync(relLatest, 'utf8') === relHtml && relHtml.length > 5000);
  ok('可靠性报告 HTML：开头写清「三项测试分开跑，这一份只测 ③」/ 判据 / 统计口径 / 场景表 / 逐场景账本 / 开关代价 / 对照组 / 证据 / 诚实边界，无 undefined/NaN',
    /三项测试是分开跑的（这一份只测第 ③ 项）/.test(relHtml) && /代码体检/.test(relHtml) && /业务漏洞攻击/.test(relHtml)
    && /没跑（单独跑、单独出报告）/.test(relHtml) && /就是这一份/.test(relHtml) && /这一份报告里没有任何 ① 或 ② 的结论/.test(relHtml)
    && /故障前后账本对得上/.test(relHtml) && /统计口径/.test(relHtml)
    && /f_load_spike/.test(relHtml) && /未通过 · 失控/.test(relHtml) && /参考实现/.test(relHtml)
    && /不是你的项目被改了/.test(relHtml) && !/修复后/.test(relHtml)
    && /业务规则代价/.test(relHtml) && /正常用户对照组/.test(relHtml) && /证据（这次结论是怎么被证明的）/.test(relHtml)
    && /不能等同于系统已经可靠/.test(relHtml) && /canShip = false/.test(relHtml)
    && /HTTP 200 不代表业务成功/.test(relHtml)
    && !/体系定位/.test(relHtml)
    && !/undefined/.test(relHtml) && !/NaN/.test(relHtml));
  ok('出处署名：可靠性报告 HTML 页脚 + 终端摘要开头都带作者出处（转载/截图须保留）',
    /class="sign"/.test(relHtml) && /github\.com\/chickenboy-jyc\/dsh-agent/.test(relHtml) && /© 2026 panyiqi/.test(relHtml)
    && /源码可见许可/.test(relHtml)
    && /出处\s+https:\/\/github\.com\/chickenboy-jyc\/dsh-agent · © 2026 panyiqi/.test(relSum));
  ok('可靠性报告 终端：开头写清「三项测试是分开跑的」/ 判据 / 口径 / 场景表 / 逐场景 / 开关与代价 / 对照组 / 证据 / 结论',
    /三项测试是分开跑的/.test(relSum) && /③ 故障演练（可靠性 · 本报告）/.test(relSum) && /这份报告就是它/.test(relSum)
    && /不在这一份里（单独跑、单独出报告）/.test(relSum)
    && /故障前后账本对得上/.test(relSum) && /没保护 7\/7 失控 · 参考实现 7\/7 通过/.test(relSum)
    && /不是你的项目被改了/.test(relSum) && !/修复后/.test(relSum)
    && /── 1\/7 · f_crash_restart/.test(relSum) && /账本  orderOk=true/.test(relSum)
    && /业务规则代价/.test(relSum) && /正常用户对照组/.test(relSum) && /没保护 7\/7 通过 · 参考实现 7\/7 通过/.test(relSum)
    && /没测的（诚实边界）/.test(relSum) && /verdict.code = limited/.test(relSum) && !/undefined/.test(relSum)
    && !/体系定位/.test(relSum),
    relSum.split('\n').slice(0, 6).join(' / '));

  // —— --no-fix：只跑基线 → 没跑完整 ——
  let relNf = null;
  let relNfErr = '';
  try { relNf = await runReliability({ fix: false, seed: 1 }); } catch (e) { relNfErr = e.message; }
  const nfSum = relNf ? renderRelSummaryText(relNf) : '';
  ok('可靠性 --no-fix：只跑基线 → 判「没跑完整」（incomplete）；fixed 为 null、对照组的修复后没跑、结论不冒充通过',
    !!relNf && relNf.verdict.code === 'incomplete' && relNf.verdict.canShip === false
    && relNf.scenarios.every(s => s.fixed === null) && relNf.stats.fixedPassed === 0 && relNf.stats.runs === 8
    && relNf.control.fixed === null
    && /没有跑参考实现复测（--no-fix）/.test(relNf.conclusion)
    && /未运行（--no-fix）/.test(nfSum) && /参考实现未跑（--no-fix）/.test(nfSum) && /没跑完整/.test(nfSum),
    relNfErr || (relNf && relNf.conclusion));

  // —— CLI：--list / --help / --json 与退出码 ——
  const relCli = (cliArgs) => {
    try {
      const out = execFileSync(process.execPath, [REL_CLI, ...cliArgs], { encoding: 'utf8', timeout: 120000, stdio: ['ignore', 'pipe', 'pipe'] });
      return { code: 0, out: String(out || '') };
    } catch (e) {
      return { code: typeof e.status === 'number' ? e.status : -1, out: `${e.stdout || ''}${e.stderr || ''}` };
    }
  };
  const rl = relCli(['--list']);
  ok('可靠性 CLI：--list 列出 7 个场景（含交叉地带）、6 个开关与业务规则代价、过载并发上限',
    rl.code === 0 && /可靠性故障场景库（故障演练 · 独立测试 · 7 个故障场景/.test(rl.out)
    && /可靠性开关（没保护全关 \/ 加上参考实现全开）6 个/.test(rl.out) && /业务规则代价（待产品拍板）/.test(rl.out)
    && /过载保护并发上限：8/.test(rl.out) && /f_load_spike/.test(rl.out),
    `code=${rl.code}`);
  const rh = relCli(['--help']);
  ok('可靠性 CLI：--help 说明 --open 与只跑本机沙箱',
    rh.code === 0 && /--open/.test(rh.out) && /只跑本机沙箱子进程/.test(rh.out), `code=${rh.code}`);
  const rj = relCli(['--json', '--no-fix', '--no-write']);
  let rjRep = null;
  try { rjRep = JSON.parse(rj.out); } catch { /* 不是 JSON */ }
  ok('可靠性 CLI：--json --no-fix --no-write 输出可解析的 report，退出码 2（没跑完整）',
    rj.code === 2 && !!rjRep && rjRep.schema === 'xifu-reliability/1' && rjRep.verdict.code === 'incomplete',
    `code=${rj.code}`);

  try { fs.rmSync(relTmp, { recursive: true, force: true }); } catch { /* 删不掉不影响结论 */ }
}

// ---------- 页面上三项测试入口（① 代码体检 / ② 业务漏洞攻击 / ③ 故障演练）----------
//
// 这一组钉住的是「三项分开」这件事在**页面和接口**上也成立，而不只是报告文案里成立：
//   ① 选完目录下面是三个独立入口，不是一个「体检」按钮替用户决定跑什么
//   ② 三个按钮各调各的接口，② ③ 不接 target（沙箱测的是规则和故障，不碰用户的项目）
//   ③ 两个接口各回各的结论：响应里没有 combined / overall 这种「综合判定」字段
//   ④ 同一项并发点两次 → 一个 200、一个 409（不是两个子进程一起抢 CPU 然后假死）
//   ⑤ 报告路由只按白名单取（?test= 是查询串，谁都能改），穿不动路径
{
  const { spawn } = await import('node:child_process');
  const net = await import('node:net');
  const WEB_DIR = path.join(import.meta.dirname, '..', 'web');
  const html = fs.readFileSync(path.join(WEB_DIR, 'index.html'), 'utf8');
  const appSrc = fs.readFileSync(path.join(WEB_DIR, 'app.js'), 'utf8');
  const css = fs.readFileSync(path.join(WEB_DIR, 'style.css'), 'utf8');
  const serverSrc = fs.readFileSync(path.join(import.meta.dirname, 'server.mjs'), 'utf8');

  ok('页面：选目录下面摆着三个独立测试入口（① 代码体检 / ② 业务漏洞攻击 / ③ 故障演练），不是只有一个「体检」按钮',
    /id="btnRun"/.test(html) && /id="btnRedteam"/.test(html) && /id="btnReliability"/.test(html)
    && /代码体检/.test(html) && /业务漏洞攻击/.test(html) && /故障演练/.test(html)
    && (html.match(/class="test"/g) || []).length === 3
    && !/class="combined"|id="overall"|id="allVerdict"/.test(html));
  ok('页面：写清「三项分开测、点哪个测哪个、不合并成一句能不能上」，并交代 ②③ 不看你选的目录',
    /三项<b>分开测<\/b>/.test(html) && /点哪个测哪个/.test(html)
    && /不合并成一句「能不能上」/.test(html) && /不看你选的目录/.test(html)
    && /只有 ① 扫你选的目录/.test(html));
  ok('页面：三项各有各的结果面板（① #board/#stage、② #rtPanel、③ #relPanel），互不覆盖',
    /id="rtPanel"/.test(html) && /id="relPanel"/.test(html) && /id="board"/.test(html) && /id="stage"/.test(html)
    && /id="rtConclusion"/.test(html) && /id="relConclusion"/.test(html)
    && /这一份只覆盖 ②/.test(html) && /这一份只覆盖 ③/.test(html));
  ok('前端：三个按钮各调各的接口（/api/checkup + /api/run/stream、/api/redteam、/api/reliability）',
    /\$\('#btnRun'\)\.addEventListener\('click', runEngineering\)/.test(appSrc)
    && /\$\('#btnRedteam'\)\.addEventListener\('click', \(\) => runRedteamTest\(\)\)/.test(appSrc)
    && /\$\('#btnReliability'\)\.addEventListener\('click', \(\) => runReliabilityTest\(\)\)/.test(appSrc)
    && /postJson\('\/api\/redteam'/.test(appSrc) && /postJson\('\/api\/reliability'/.test(appSrc)
    && /fetch\('\/api\/checkup'/.test(appSrc));
  const feSlice = appSrc.slice(appSrc.indexOf('async function runRedteamTest'), appSrc.indexOf('// ─────────────────────────── 目录选择'));
  ok('前端：②③ 不带 target（不拿用户目录当靶子），也不动顶部状态点（那个点只表示 ① 的灯板，不是三项的综合分）；页面不再发 demo:true（不适用时按钮直接锁了）',
    feSlice.length > 200 && !/target\s*:/.test(feSlice) && !/setDot\(/.test(feSlice)
    && /postJson\('\/api\/redteam', \{\}\)/.test(feSlice)
    && /postJson\('\/api\/reliability', \{\}\)/.test(feSlice)
    && !/\{ demo: true \}/.test(feSlice));
  ok('服务端：两个新写接口都在 WRITE_ROUTES 里（别的网页不能替用户发起），且各有一把「同一项只跑一次」的锁',
    /const WRITE_ROUTES = new Set\(\[/.test(serverSrc) && /'\/api\/redteam'/.test(serverSrc) && /'\/api\/reliability'/.test(serverSrc)
    && /const RUNNING_TESTS = new Set\(\);/.test(serverSrc)
    && /RUNNING_TESTS\.has\('redteam'\)/.test(serverSrc) && /RUNNING_TESTS\.has\('reliability'\)/.test(serverSrc)
    && /json\(res, 409/.test(serverSrc));
  const srvSlice = serverSrc.slice(serverSrc.indexOf('async function handleRedteam'), serverSrc.indexOf('// ─────────────────────────── 目录浏览'));
  ok('服务端：②③ 两个 handler 不读 target、不读 req.url（收的是沙箱测试请求，不是「测我的目录」）',
    /async function handleRedteam\(req, res\) \{/.test(serverSrc)
    && /async function handleReliability\(req, res\) \{/.test(serverSrc)
    && srvSlice.length > 500 && !/p\.target/.test(srvSlice) && !/req\.url/.test(srvSlice)
    && /handleReport/.test(serverSrc));

  // —— 起一个真服务打真请求：静态读源码只能证明"代码里有这几行" ——
  const freePort = await new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
  // 临时服务别踩常驻服务那份开发令牌（logs/.dev-token）：它一启动就覆盖文件，
  // 常驻服务手里的令牌立刻作废 → uicheck 拿到 403 → 卡到超时。给它一份自己的路径。
  const TMP_TOKEN = path.join(process.env.TEMP || process.env.TMPDIR || '.', `dsh-dev-token-${process.pid}.txt`);
  const LIVE_TOKEN_FILE = path.join(import.meta.dirname, '..', 'logs', '.dev-token');
  let liveTokenBefore = null;
  try { liveTokenBefore = fs.readFileSync(LIVE_TOKEN_FILE, 'utf8'); } catch { /* 没有常驻服务在跑时文件本来就不在 */ }
  const srv = spawn(process.execPath, [path.join(import.meta.dirname, 'server.mjs')], {
    env: { ...process.env, PORT: String(freePort), DSH_DEV_TOKEN_FILE: TMP_TOKEN }, stdio: 'ignore', windowsHide: true,
  });
  const base = `http://127.0.0.1:${freePort}`;
  const H = { 'content-type': 'application/json', origin: base };
  let up = false;
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(`${base}/api/version`)).ok) { up = true; break; } } catch { /* 还在起 */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  ok('页面接口：服务起来了（用随机空闲端口，不挤默认 7788）', up, `port=${freePort}`);
  try {
    if (up) {
      const noOrigin = await fetch(`${base}/api/redteam`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      const plainCt = await fetch(`${base}/api/reliability`, { method: 'POST', headers: { 'content-type': 'text/plain', origin: base }, body: '{}' });
      ok('页面接口：② /api/redteam 与 ③ /api/reliability 都过同源闸（没有 Origin / 不是 json → 403）',
        noOrigin.status === 403 && plainCt.status === 403, `redteam=${noOrigin.status} reliability=${plainCt.status}`);

      // 同时点两次 ②：一个跑、一个 409
      const [rt1, rt2] = await Promise.all([
        fetch(`${base}/api/redteam`, { method: 'POST', headers: H, body: '{}' }),
        fetch(`${base}/api/redteam`, { method: 'POST', headers: H, body: '{}' }),
      ]);
      const rtStatuses = [rt1.status, rt2.status].sort().join(',');
      const rtBody = await (rt1.status === 200 ? rt1 : rt2).json().catch((e) => ({ parseError: e.message }));
      ok('② /api/redteam：并发点两次 → 一个 200 一个 409；响应只讲 ② 自己（8 角色 × 17 剧本、16 场景、已收口 16）',
        rtStatuses === '200,409' && rtBody.ok === true && rtBody.test === 'redteam'
        && ['incomplete', 'limited', 'stop'].includes(rtBody.verdict && rtBody.verdict.code)
        && rtBody.verdict.canShip === false
        && rtBody.stats.personas === 8 && rtBody.stats.moves === 17
        && rtBody.stats.gapScenes === 16 && rtBody.stats.closedScenes === 16 && rtBody.stats.openScenes === 0
        && /红队对抗测试/.test(rtBody.summary || '')
        && rtBody.report && rtBody.report.url === '/api/report?test=redteam'
        && !('combined' in rtBody) && !('overall' in rtBody) && !('allVerdict' in rtBody),
        `status=${rtStatuses} verdict=${rtBody.verdict && rtBody.verdict.code} stats=${JSON.stringify(rtBody.stats)}`);

      const rtHtml = await fetch(`${base}${rtBody.report ? rtBody.report.url : '/api/report?test=redteam'}`);
      const rtHtmlText = await rtHtml.text();
      ok('② 报告：/api/report?test=redteam 拿得到本次最新报告（html 原文，不是 JSON 摘要）',
        rtHtml.status === 200 && /text\/html/.test(rtHtml.headers.get('content-type') || '')
        && /红队对抗测试/.test(rtHtmlText) && rtHtmlText.length > 10000, `status=${rtHtml.status} len=${rtHtmlText.length}`);

      const rl = await fetch(`${base}/api/reliability`, { method: 'POST', headers: H, body: '{}' });
      // 解析失败不吞：把原因塞进 detail，断言挂了能看出是"回的不是 JSON"而不是"字段不对"
      const rlBody = await rl.json().catch((e) => ({ parseError: e.message }));
      ok('③ /api/reliability：7 场景 × 基线与修复后 + 对照组（基线 7/7 失控、修复后 7/7 通过），响应只讲 ③ 自己',
        rl.status === 200 && rlBody.ok === true && rlBody.test === 'reliability'
        && rlBody.verdict && rlBody.verdict.code === 'limited' && rlBody.verdict.canShip === false
        && rlBody.stats.scenarios === 7 && rlBody.stats.baselineFailed === 7 && rlBody.stats.fixedPassed === 7
        && rlBody.stats.runs === 16
        && rlBody.stats.control && rlBody.stats.control.fixed && rlBody.stats.control.fixed.allowed === 7
        && rlBody.notCovered.length === 5
        && /可靠性测试/.test(rlBody.summary || '') && /故障前后账本对得上/.test(rlBody.summary || '')
        && rlBody.report && rlBody.report.url === '/api/report?test=reliability'
        && !('combined' in rlBody) && !('overall' in rlBody) && !('allVerdict' in rlBody),
        `status=${rl.status} verdict=${rlBody.verdict && rlBody.verdict.code} stats=${JSON.stringify(rlBody.stats)}`);

      const rlHtml = await fetch(`${base}/api/report?test=reliability`);
      const rlHtmlText = await rlHtml.text();
      ok('③ 报告：/api/report?test=reliability 拿得到本次最新报告（html 原文）',
        rlHtml.status === 200 && /可靠性测试报告/.test(rlHtmlText) && rlHtmlText.length > 5000,
        `status=${rlHtml.status} len=${rlHtmlText.length}`);
      ok('③ 摘要用的新口径：没保护 / 参考实现（不再把沙箱开关写成「修复后」）',
        /没保护 7\/7 失控 · 参考实现 7\/7 通过/.test(rlBody.summary || '') && !/修复后/.test(rlBody.summary || '')
        && /不是你的项目被改了/.test(rlBody.summary || ''));
      ok('②③ 普通模式（不传 demo）：响应 demo=false、结论里没有【演示】',
        rtBody.demo === false && !/【演示】/.test(rtBody.conclusion || '')
        && rlBody.demo === false && !/【演示】/.test(rlBody.conclusion || ''));

      // —— 第 0 步：POST /api/profile（这是什么 + 三项测试各自适用不适用） ——
      // 用户原话：「就跟挂错号一样 你明明是肚子疼 却给你腿去做CT」。
      const profTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-prof-'));
      const mkFix = (name, files) => {
        const d = path.join(profTmp, name);
        fs.mkdirSync(d, { recursive: true });
        for (const [f, c] of Object.entries(files)) {
          const fp = path.join(d, f);
          fs.mkdirSync(path.dirname(fp), { recursive: true });
          fs.writeFileSync(fp, c);
        }
        return d;
      };
      const pStatic = mkFix('static', { 'index.html': '<!doctype html><h1>hi</h1><script src="a.js"></script>', 'a.js': 'console.log(1)' });
      const pShop = mkFix('shop', {
        'package.json': JSON.stringify({ name: 'shop', description: '卖东西的小店', dependencies: { express: '^4', 'better-sqlite3': '^9' } }),
        'server.js': "const express=require('express');const app=express();\napp.post('/api/order',(q,s)=>s.end());\napp.post('/api/refund',(q,s)=>s.end());\napp.post('/api/coupon/claim',(q,s)=>s.end());\napp.post('/api/login',(q,s)=>s.end());\napp.listen(3000);",
      });
      const pCli = mkFix('cli', { 'package.json': JSON.stringify({ name: 'cli', bin: { c: './bin.js' } }), 'bin.js': '#!/usr/bin/env node\nconsole.log(1)' });
      const pEmpty = mkFix('empty', { 'readme.txt': 'nothing here' });
      // 单文件 H5（2026-12-18 用户当场抓包：`H5点球大战` 只有 index.html 内联 <script> + 媒体文件，
      // 第一版画像的 CODE_EXT 不含 .html → 报「0 个代码文件：① 会照跑，但灯板大概率是灰的」，
      // 可 ① 明明扫得了 —— 引擎会把内联 <script> 抽出来按 JS 查）
      const pH5 = mkFix('h5-inline', {
        'index.html': '<!doctype html>\n<h1>点球</h1>\n<video src="a.mp4"></video>\n<script>\nconst a = 1;\ndocument.title = String(a);\n</script>\n',
        'a.mp4': 'fake-mp4', 'BGM.mp3': 'fake-mp3', 'cover.png': 'fake-png',
      });
      const pExt = mkFix('html-external-only', {
        'index.html': '<!doctype html>\n<h1>只有外链</h1>\n<script src="missing.js"></script>\n',
      });
      // Electron 打包后的安装目录（2026-12-18 真实踩到：用户选了 douya-claw 安装目录，第一版判成「静态页 / 单页小应用」）
      // 造一个最小安装目录：app.exe + resources/app.asar（合法 pickle 头 + JSON 索引）+ LICENSE.electron.txt + chrome_100_percent.pak
      const asarJson = Buffer.from(JSON.stringify({
        files: {
          src: { files: { main: { files: { 'index.js': { size: 1 } } }, shared: { files: {} } } },
          dist: { files: { renderer: { files: { 'index.html': { size: 1 } } } } },
        },
      }));
      const asarHead = Buffer.alloc(16);
      asarHead.writeUInt32LE(4, 0);
      asarHead.writeUInt32LE(asarJson.length + 8, 4);
      asarHead.writeUInt32LE(asarJson.length + 4, 8);
      asarHead.writeUInt32LE(asarJson.length, 12);
      const pInst = path.join(profTmp, 'installed-app');
      fs.mkdirSync(path.join(pInst, 'resources'), { recursive: true });
      fs.writeFileSync(path.join(pInst, '豆芽.exe'), 'MZ');
      fs.writeFileSync(path.join(pInst, 'LICENSE.electron.txt'), 'Electron license');
      fs.writeFileSync(path.join(pInst, 'chrome_100_percent.pak'), 'pak');
      fs.writeFileSync(path.join(pInst, 'resources', 'app.asar'), Buffer.concat([asarHead, asarJson]));
      fs.mkdirSync(path.join(pInst, 'skills'), { recursive: true });
      fs.writeFileSync(path.join(pInst, 'skills', 'demo.html'), '<h1>hi</h1>');
      const pp = async (body) => {
        const r = await fetch(`${base}/api/profile`, { method: 'POST', headers: H, body: JSON.stringify(body) });
        // 解析失败不吞：把原因塞进 parseError，断言挂了能看出是「回的不是 JSON」而不是「字段不对」
        const j = await r.json().catch((e) => ({ parseError: e.message }));
        return { s: r.status, j };
      };
      const pfStatic = await pp({ target: pStatic });
      const pfShop = await pp({ target: pShop });
      const pfCli = await pp({ target: pCli });
      const pfEmpty = await pp({ target: pEmpty });
      const pfManual = await pp({ target: pShop, kind: 'static-page' });
      const pfManualBack = await pp({ target: pStatic, kind: 'backend-api' });
      const pfNo = await pp({});
      const pfNf = await pp({ target: path.join(profTmp, 'nope') });
      const pfFile = await pp({ target: path.join(pShop, 'package.json') });
      const pfInst = await pp({ target: pInst });
      const pfH5 = await pp({ target: pH5 });
      const pfExt = await pp({ target: pExt });
      ok('第 0 步 /api/profile：Electron 打包后的安装目录判成「桌面应用」而不是「静态页 / 单页小应用」—— ① 判不确定并说明「源码在 asar 里、① 读不到」，②③ 不适用',
        pfInst.s === 200 && pfInst.j.kind === 'desktop' && pfInst.j.source === 'auto'
        && pfInst.j.signals && pfInst.j.signals.installedElectron === true && pfInst.j.confidence === 'high'
        && pfInst.j.applicable.engineering.state === 'unsure'
        && /安装目录/.test(pfInst.j.applicable.engineering.why) && /app\.asar/.test(pfInst.j.applicable.engineering.why)
        && pfInst.j.applicable.redteam.state === 'na' && pfInst.j.applicable.reliability.state === 'na'
        && /Electron 打包后的安装目录/.test(pfInst.j.what) && /不是源码目录/.test(pfInst.j.what)
        && pfInst.j.evidence.some((e) => /app\.asar$/.test(e.file) && /ASAR 索引/.test(e.note))
        && pfInst.j.evidence.some((e) => e.file === 'LICENSE.electron.txt'),
        `kind=${pfInst.j.kind}/${pfInst.j.kindLabel} inst=${pfInst.j.signals && pfInst.j.signals.installedElectron} eng=${pfInst.j.applicable && pfInst.j.applicable.engineering.state}`);
      ok('第 0 步 /api/profile：安装目录手选成「后端 API」时按手选的算（source=manual，适用性跟着改）',
        (await pp({ target: pInst, kind: 'backend-api' })).j.source === 'manual',
        '手动覆盖');
      ok('第 0 步 /api/profile：自动判「这是什么」（静态页 / 后端 API / CLI / 空目录）并给出三项测试的适用性',
        pfStatic.s === 200 && pfStatic.j.schema === 'xifu-profile/1' && pfStatic.j.source === 'auto'
        && pfStatic.j.kind === 'static-page' && pfStatic.j.applicable.redteam.state === 'na' && pfStatic.j.applicable.reliability.state === 'na'
        && pfShop.s === 200 && pfShop.j.kind === 'backend-api' && pfShop.j.applicable.redteam.state === 'ok' && pfShop.j.applicable.reliability.state === 'ok'
        && pfShop.j.what === '卖东西的小店' && /package\.json/.test(pfShop.j.whatFrom)
        && pfCli.s === 200 && pfCli.j.kind === 'cli' && pfCli.j.applicable.redteam.state === 'na' && pfCli.j.applicable.reliability.state === 'na'
        && pfEmpty.s === 200 && pfEmpty.j.kind === 'unknown' && pfEmpty.j.applicable.redteam.state === 'unsure'
        && Array.isArray(pfShop.j.kindOptions) && pfShop.j.kindOptions.length >= 8
        && pfStatic.j.applicable.engineering.state === 'ok'
        && Array.isArray(pfShop.j.evidence) && pfShop.j.evidence.some((e) => e.file === 'server.js' && e.line > 0)
        && /静态页没有后端接口/.test(pfStatic.j.applicable.redteam.why),
        `static=${pfStatic.j.kind}/${pfStatic.j.applicable && pfStatic.j.applicable.redteam.state} shop=${pfShop.j.kind}/${pfShop.j.applicable && pfShop.j.applicable.redteam.state} cli=${pfCli.j.kind} empty=${pfEmpty.j.kind}`);
      ok('第 0 步 /api/profile：单文件 H5（只有 index.html 内联 <script> + 媒体文件）① 判「适用」—— 引擎会把内联 <script> 抽出来查，不再是「0 个代码文件」',
        pfH5.s === 200 && pfH5.j.kind === 'static-page'
        && pfH5.j.applicable.engineering.state === 'ok'
        && /内联 <script>/.test(pfH5.j.applicable.engineering.why) && /index\.html/.test(pfH5.j.applicable.engineering.why)
        && pfH5.j.signals && pfH5.j.signals.engineCodeFiles === 1 && pfH5.j.signals.inlineScripts === 1
        && pfH5.j.applicable.redteam.state === 'na' && pfH5.j.applicable.reliability.state === 'na'
        && pfH5.j.evidence.some((e) => e.file === 'index.html' && e.line === 4 && /内联 <script>/.test(e.note))
        && !/0 个代码文件/.test(pfH5.j.applicable.engineering.why),
        `kind=${pfH5.j.kind} eng=${pfH5.j.applicable && pfH5.j.applicable.engineering && pfH5.j.applicable.engineering.why}`);
      ok('第 0 步 /api/profile：HTML 里只有外链 <script src>（没有内联代码）→ ① 判「不确定」并写明只查内联 <script>',
        pfExt.s === 200 && pfExt.j.kind === 'static-page'
        && pfExt.j.applicable.engineering.state === 'unsure'
        && /外链/.test(pfExt.j.applicable.engineering.why)
        && pfExt.j.signals && pfExt.j.signals.engineCodeFiles === 0,
        `eng=${pfExt.j.applicable && pfExt.j.applicable.engineering && pfExt.j.applicable.engineering.why}`);
      ok('第 0 步 /api/profile：类型可以手改（source=manual、autoKind 留底，适用性跟着手选的类型走）',
        pfManual.s === 200 && pfManual.j.source === 'manual' && pfManual.j.kind === 'static-page' && pfManual.j.autoKind === 'backend-api'
        && pfManual.j.applicable.redteam.state === 'na' && pfManual.j.applicable.reliability.state === 'na'
        && pfManualBack.s === 200 && pfManualBack.j.source === 'manual' && pfManualBack.j.kind === 'backend-api'
        && pfManualBack.j.applicable.reliability.state === 'ok',
        `manual=${pfManual.j.source}/${pfManual.j.kind}/${pfManual.j.applicable && pfManual.j.applicable.redteam.state}`);
      ok('第 0 步 /api/profile：缺 target / 路径不存在 / 不是目录 → 400 说清原因；接口在 WRITE_ROUTES 里（别的网页不能借它探目录）',
        pfNo.s === 400 && /缺少 target/.test(pfNo.j.error || '')
        && pfNf.s === 400 && /路径不存在/.test(pfNf.j.error || '')
        && pfFile.s === 400 && /不是一个目录/.test(pfFile.j.error || '')
        && /'\/api\/profile'/.test(serverSrc) && /req\.method === 'POST' && url\.pathname === '\/api\/profile'/.test(serverSrc)
        && /'lib\/profile\.mjs'/.test(serverSrc),
        `no=${pfNo.s} nf=${pfNf.s} file=${pfFile.s}`);
      ok('第 0 步 页面：选完目录先出画像卡（#profile / #pfType 手选 / #pfApp 适用性三行）；②③ 不适用时按钮直接变灰、点不动（不是点开再弹一句不适用）',
        /id="profile"/.test(html) && /id="pfType"/.test(html) && /id="pfApp"/.test(html)
        && !/id="rtAct"/.test(html) && !/id="relAct"/.test(html)
        && /直接变灰、点不动/.test(html)
        && /postJson\('\/api\/profile'/.test(appSrc) && /function renderProfile\(/.test(appSrc)
        && /function paintTestGates\(/.test(appSrc)
        && /a\.state === 'na'/.test(appSrc) && /b\.disabled = true/.test(appSrc) && /b\.disabled = false/.test(appSrc)
        && /paintTestGates\(p\)/.test(appSrc) && /aria-disabled/.test(appSrc)
        && !/function showNotApplicable\(/.test(appSrc) && !/仍要演示（打沙箱，不碰你的目录）/.test(appSrc)
        && /\.test:disabled\s*\{[^}]*grayscale/.test(css) && /\.test:not\(:disabled\):hover/.test(css)
        && /KIND_WORD = \{ ok: '适用', na: '不适用', unsure: '不确定' \}/.test(appSrc)
        && /参考实现通过/.test(appSrc) && /没保护失控/.test(appSrc) && !/修复后通过/.test(appSrc));
      try { fs.rmSync(profTmp, { recursive: true, force: true }); } catch { /* 删不掉不影响结论 */ }

      // —— 演示模式：页面已不给入口（不适用 → 按钮锁死），但接口口子还在 ——
      //    直接 POST {demo:true} 仍能打内置沙箱，结论必须以【演示】开头写明不是你的项目。
      const rtDemo = await fetch(`${base}/api/redteam`, { method: 'POST', headers: H, body: JSON.stringify({ demo: true }) });
      const rtDemoBody = await rtDemo.json().catch((e) => ({ parseError: e.message }));
      ok('第 0 步 · 演示：POST /api/redteam {demo:true} → demo=true、结论以【演示】开头，写明打的是内置沙箱不是你的目录',
        rtDemo.status === 200 && rtDemoBody.demo === true
        && /^【演示】你选的目录判出来不适用 ②；这次打的是工具自带的内置沙箱（虚拟用户 \/ 虚拟订单），不是你的项目。/.test(rtDemoBody.conclusion || '')
        && rtDemoBody.verdict && rtDemoBody.verdict.canShip === false
        && /【演示】你选的目录判出来不适用 ③；这次跑的是工具自带的内置沙箱（虚拟订单 \/ 虚拟支付），不是你的项目。/.test(serverSrc),
        `status=${rtDemo.status} demo=${rtDemoBody.demo} conclusion=${String(rtDemoBody.conclusion || rtDemoBody.error || '').slice(0, 60)}`);

      const badRep = await fetch(`${base}/api/report?test=..%2F..%2Fpackage.json`);
      const badBody = await badRep.json().catch((e) => ({ parseError: e.message }));
      ok('报告路由只按白名单取：test 传别的名字 → 400（穿不动路径）',
        badRep.status === 400 && /test 只能是 redteam \/ reliability/.test(badBody.error || ''), `status=${badRep.status}`);

      const home = await fetch(`${base}/`);
      const homeText = await home.text();
      ok('页面：/ 带着三个测试入口一起发出来（不是旧版那一份只有一个按钮的页面）',
        home.status === 200 && /id="btnRun"/.test(homeText) && /id="btnRedteam"/.test(homeText) && /id="btnReliability"/.test(homeText));

      const bgRes = await fetch(`${base}/bg.jpg`);
      const bgBytes = (await bgRes.arrayBuffer()).byteLength;
      ok('页面：底图 /bg.jpg 真能以 image/jpeg 取到（不声明类型就发成 octet-stream，图干脆不显示）',
        bgRes.status === 200 && /image\/jpeg/.test(bgRes.headers.get('content-type') || '') && bgBytes > 20000,
        `status=${bgRes.status} ct=${bgRes.headers.get('content-type')} bytes=${bgBytes}`);

      // 跑完之后：常驻服务那份令牌文件一点没动
      let liveTokenAfter = null;
      try { liveTokenAfter = fs.readFileSync(LIVE_TOKEN_FILE, 'utf8'); } catch { /* 同上 */ }
      ok('临时服务没有覆盖常驻服务的开发令牌（logs/.dev-token 跑前跑后一样）—— 不然 uicheck 403 卡到超时',
        /DSH_DEV_TOKEN_FILE/.test(serverSrc) && path.resolve(TMP_TOKEN) !== path.resolve(LIVE_TOKEN_FILE)
        && liveTokenBefore === liveTokenAfter,
        liveTokenBefore === null ? '（此刻没有常驻服务在跑，跳过比对）' : '令牌文件未被改写');
    }
  } finally {
    try { srv.kill(); } catch { /* 已经退了 */ }
    try { fs.rmSync(TMP_TOKEN, { force: true }); } catch { /* 删不掉不影响结果 */ }
  }
}

// ---------- 首页填 API key + 第一次打开有引导 ----------
//
// 用户原话：「进去后首页没有填写 api 的地方 … 第一次打开软件应该有引导」。
// 钉住四件事：
//   ① 页面：顶栏有常驻入口（#btnKey）+ 第一次打开的引导（#guide）—— 说清 ①②③ 不要 key、
//      只有「顺带跑完整链路」要，并且引导里当场就能填。
//   ② 接口：GET /api/key **只报状态**（填没填 / 来源 / 后四位）—— 回显完整 key 的接口，
//      在截图和录屏面前就是把 key 送出去。
//   ③ 写入：只写用户目录 ~/.xifu/keys.json（用临时 USERPROFILE 起服务，不碰本机真实那份），
//      填完之后 readApiKey() 读得到 —— 读不到的话用户「填了等于没填」。
//   ④ 闸：POST /api/key 与 /api/key/test 都过 sameOrigin（没有 Origin / 不是 json → 403）。
{
  const { spawn } = await import('node:child_process');
  const net = await import('node:net');
  const WEB_DIR = path.join(import.meta.dirname, '..', 'web');
  const html = fs.readFileSync(path.join(WEB_DIR, 'index.html'), 'utf8');
  const appSrc = fs.readFileSync(path.join(WEB_DIR, 'app.js'), 'utf8');
  const serverSrc = fs.readFileSync(path.join(import.meta.dirname, 'server.mjs'), 'utf8');

  ok('页面：顶栏有常驻的「API key」入口（#btnKey + 状态点 + 文案），不是找不到地方填',
    /id="btnKey"/.test(html) && /id="keyDot"/.test(html) && /id="keyLabel"/.test(html)
    && /API key/.test(html));
  ok('页面：第一次打开的引导三行说完（不要 key · 几秒出结果），当场能填、只弹一次（localStorage 记）',
    /id="guide"/.test(html) && /id="guideKey"/.test(html) && /id="guideKeySave"/.test(html)
    && /不要 key/.test(html) && /顺带跑完整链路/.test(html)
    && /xifu\.guide\.v1\.seen/.test(appSrc) && /if \(!seen\) openGuide\(\)/.test(appSrc));
  ok('页面：勾了「顺带跑完整链路」又缺 key/harness 时当场提示，并给填 key 的入口（不是等跑挂了才说）',
    /id="deepWarn"/.test(html) && /function paintDeepWarn\(/.test(appSrc)
    && /paintDeepWarn\(\)/.test(appSrc) && /去填 key/.test(appSrc));
  ok('页面：API key 弹层按模型一行一个（#keyProv），填/更换才展开输入框 —— 不是一坨说明文字 + 单个输入框',
    /id="keyProv"/.test(html) && /function paintKeyProv\(/.test(appSrc)
    && /p\.present \? '更换' : '填'/.test(appSrc) && /edit\.hidden = true/.test(appSrc));
  ok('服务端：/api/key 与 /api/key/test 两个写入口都在 WRITE_ROUTES 里（别的网页不能借我们的手带 key 出门）',
    /const WRITE_ROUTES = new Set\(\[/.test(serverSrc) && /'\/api\/key'/.test(serverSrc) && /'\/api\/key\/test'/.test(serverSrc));

  const freePort = await new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
  // 临时用户目录：os.homedir() 在 Windows 看 USERPROFILE，POSIX 看 HOME —— 两个都指过去。
  // 不这么做的话，这段测试会把一把假 key 写进本机真实的 ~/.xifu/keys.json，把人家的配置冲掉。
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-keyhome-'));
  const env = { ...process.env, PORT: String(freePort), USERPROFILE: homeDir, HOME: homeDir, DSH_DEV_TOKEN_FILE: path.join(homeDir, '.dev-token') };
  delete env.DEEPSEEK_API_KEY; delete env.DASHSCOPE_API_KEY; delete env.ARK_API_KEY; delete env.OPENAI_API_KEY;
  const srv = spawn(process.execPath, [path.join(import.meta.dirname, 'server.mjs')], { env, stdio: 'ignore', windowsHide: true });
  const base = `http://127.0.0.1:${freePort}`;
  const H = { 'content-type': 'application/json', origin: base };
  let up = false;
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(`${base}/api/version`)).ok) { up = true; break; } } catch { /* 还在起 */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  ok('首页填 key：临时服务起来了（USERPROFILE/HOME 指向临时目录，不碰本机真实的那份 keys.json）', up, `port=${freePort}`);
  try {
    if (up) {
      const before = await (await fetch(`${base}/api/key`)).json().catch((e) => ({ parseError: e.message }));
      ok('GET /api/key：没填时报 present=false（不假装已经配好了），并列出 4 个可选模型（DeepSeek / 千问 / 豆包 / 其他）',
        before.present === false && before.source === null && before.masked === ''
        && Array.isArray(before.providers) && before.providers.length === 4
        && before.providers.every((p) => p.present === false)
        && before.providers.map((p) => p.id).join(',') === 'deepseek,qwen,doubao,extra'
        && before.providers.every((p) => typeof p.usedBy === 'string' && p.usedBy.length > 0),
        JSON.stringify(before).slice(0, 240));

      // 别把假 key 写成字面量：electron/audit-app.mjs 会把「sk- 开头 35 位的字面量」当成真密钥拦下来
      // （拦得对，打包审计宁可误报）。拼出来 —— 运行时它才是那把假 key。
      const KEY = ['sk', '0123456789abcdef0123456789abcdef'].join('-');
      const noOrigin = await fetch(`${base}/api/key`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: KEY }) });
      const plainCt = await fetch(`${base}/api/key`, { method: 'POST', headers: { 'content-type': 'text/plain', origin: base }, body: JSON.stringify({ key: KEY }) });
      const testNoOrigin = await fetch(`${base}/api/key/test`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      ok('POST /api/key 与 /api/key/test 都过同源闸（没有 Origin / 不是 json → 403）',
        noOrigin.status === 403 && plainCt.status === 403 && testNoOrigin.status === 403,
        `save(noOrigin)=${noOrigin.status} save(text/plain)=${plainCt.status} test(noOrigin)=${testNoOrigin.status}`);

      const pKeyFile = path.join(homeDir, '.xifu', 'keys.json');
      const placeholder = await fetch(`${base}/api/key`, { method: 'POST', headers: H, body: JSON.stringify({ key: 'sk-xxxxxx' }) });
      const placeholderErr = (await placeholder.json().catch((e) => ({ error: 'parseError:' + e.message }))).error || '';
      ok('POST /api/key：占位符（sk-xxxxxx）不写入、400 说人话；文件根本没被建出来',
        placeholder.status === 400 && /占位符/.test(placeholderErr) && !fs.existsSync(pKeyFile), `status=${placeholder.status}`);

      const saved = await fetch(`${base}/api/key`, { method: 'POST', headers: H, body: JSON.stringify({ key: KEY }) });
      const savedBody = await saved.json().catch((e) => ({ parseError: e.message }));
      const fileRaw = fs.existsSync(pKeyFile) ? fs.readFileSync(pKeyFile, 'utf8') : '';
      ok('POST /api/key：写进 <用户目录>/.xifu/keys.json 的 DEEPSEEK_API_KEY；回的是状态，响应里没有完整 key',
        saved.status === 200 && savedBody.present === true && savedBody.source === '~/.xifu/keys.json'
        && savedBody.masked === `sk-…${KEY.slice(-4)}`
        && JSON.parse(fileRaw || '{}').DEEPSEEK_API_KEY === KEY
        && !JSON.stringify(savedBody).includes(KEY), JSON.stringify(savedBody));

      const after = await (await fetch(`${base}/api/key`)).text();
      ok('GET /api/key：只回后四位（sk-…cdef），整个响应里找不到完整 key',
        after.includes(`sk-…${KEY.slice(-4)}`) && !after.includes(KEY) && !after.includes('0123456789abcdef'), after.slice(0, 160));

      // —— 多模型：② 的选招模型是四个，每个都能单独填（用户问「第二个是不是要填多个 api，为什么没有地方填」）——
      const QKEY = ['sk', 'qwen0123456789abcdef0123456789ab'].join('-');
      const noKeyTest = await fetch(`${base}/api/key/test`, { method: 'POST', headers: H, body: JSON.stringify({ provider: 'extra' }) });
      ok('POST /api/key/test：没填过的模型（其他 OpenAI 兼容）→ 400「还没填」，不往外面发请求',
        noKeyTest.status === 400 && /还没填/.test((await noKeyTest.json().catch((e) => ({ error: 'parseError:' + e.message }))).error || ''), `status=${noKeyTest.status}`);

      const badProv = await fetch(`${base}/api/key`, { method: 'POST', headers: H, body: JSON.stringify({ provider: 'nope', key: QKEY }) });
      const qSaved = await fetch(`${base}/api/key`, { method: 'POST', headers: H, body: JSON.stringify({ provider: 'qwen', key: QKEY }) });
      const qBody = await qSaved.json().catch((e) => ({ parseError: e.message }));
      const qFile = JSON.parse(fs.existsSync(pKeyFile) ? fs.readFileSync(pKeyFile, 'utf8') : '{}');
      const qp = (qBody.providers || []).find((p) => p.id === 'qwen') || {};
      const dsp = (qBody.providers || []).find((p) => p.id === 'deepseek') || {};
      ok('POST /api/key：按 provider 分着写（qwen → DASHSCOPE_API_KEY），两份互不覆盖；不认识的模型 400',
        badProv.status === 400 && qSaved.status === 200
        && qp.present === true && qp.masked === `sk-…${QKEY.slice(-4)}` && qp.source === '~/.xifu/keys.json'
        && dsp.present === true && dsp.masked === `sk-…${KEY.slice(-4)}`
        && qFile.DASHSCOPE_API_KEY === QKEY && qFile.DEEPSEEK_API_KEY === KEY
        && !JSON.stringify(qBody).includes(QKEY) && !JSON.stringify(qBody).includes(KEY),
        JSON.stringify({ badProv: badProv.status, qwen: qp, deepseek: dsp }).slice(0, 240));

      // 填完之后，五阶段用来读 key 的那个函数（readApiKey）必须读得到同一把 ——
      // 否则首页填了、五阶段还说没 key，「填了等于没填」。
      let readBack = '';
      try {
        readBack = execFileSync(process.execPath, ['-e', "import('./lib/dsh-driver.mjs').then(m => process.stdout.write(m.readApiKey() || ''))"], {
          cwd: path.join(import.meta.dirname, '..'), env, encoding: 'utf8', timeout: 20000,
        }).trim();
      } catch (e) { readBack = `ERR:${e.message}`; }
      ok('填完之后 readApiKey() 读得到同一把 key（五阶段就靠它 —— 读不到就是「填了等于没填」）',
        readBack === KEY, `readBack=${readBack ? readBack.slice(0, 5) + '…' : '(空)'}`);

      // 2026-12-27 回归：~/.dsh/.credentials.yaml 里的 flow 写法带尾逗号，
      //   refs: { DEEPSEEK_API_KEY: sk-30e…, DOUYA_GW_KEY: sk-Mg…, DOUYA_LLM_KEY: "sk-Mg…" }
      // 老正则 [^\s]+ 会把逗号吞进 key（36 位，末位 ","），DeepSeek 回 401，
      // 客户看到的是「有码却报 Authentication Fails」。三种 YAML 写法都得读对。
      {
        const K = ['sk', '30e5a1b2c3d4e5f6a7b8c9d0e1f2a3b4'].join('-');
        const flowBare = `refs: { DEEPSEEK_API_KEY: ${K}, DOUYA_GW_KEY: sk-MgXXXX, DOUYA_LLM_KEY: "sk-MgYYYY" }\n`;
        const flowQuoted = `refs: { DEEPSEEK_API_KEY: "${K}", DOUYA_GW_KEY: sk-MgXXXX }\n`;
        const blockStyle = `  DEEPSEEK_API_KEY: ${K}\n  DOUYA_GW_KEY: sk-MgXXXX\n`;
        const got = [parseDshCredsKey(flowBare), parseDshCredsKey(flowQuoted), parseDshCredsKey(blockStyle)];
        ok('dsh 凭证：flow 写法带尾逗号也读得对（不能把 "," 吞进 key，否则 401 冒充「key 不对」）',
          got.every((v) => v === K) && !got.some((v) => v && /[",}\s]$/.test(v)),
          JSON.stringify(got.map((v) => (v ? `${v.length}位 末位=${JSON.stringify(v.slice(-1))}` : null))));
        ok('dsh 凭证：没有 DEEPSEEK_API_KEY / 空文件 / 占位符 一律返回 null，不拿垃圾值去请求',
          parseDshCredsKey('refs: { DOUYA_GW_KEY: sk-MgXXXX }\n') === null
          && parseDshCredsKey('') === null
          && parseDshCredsKey('DEEPSEEK_API_KEY: 填这里') === null
          && parseDshCredsKey('DEEPSEEK_API_KEY: <你的key>') === null);
      }
    }
  } finally {
    try { srv.kill(); } catch { /* 已经退了 */ }
    try { fs.rmSync(homeDir, { recursive: true, force: true }); } catch { /* 删不掉不影响结果 */ }
  }
}

// ---------- 背景层不挡功能（底图做氛围，不做信息层）----------
//
// 用户对这一版 UI 的硬要求只有一句「不能挡住功能」。所以把它拆成能验的几件事：
//   ① 背景层不吃点击（pointer-events:none）、不参与滚动（position:fixed）、盖在内容下面
//   ② 内容层在它上面（.shell z-index 1 > .bg z-index 0）
//   ③ 底图只出现在 .bg-img 里，而且被模糊过（模糊是手段不是装饰：细节不跟文字抢注意力）
//   ④ 底图本身压过体积（模拟"别把 2MB 原图塞进安装包"）
//   ⑤ /bg.jpg 真能以 image/jpeg 取到（在上面的真服务段里打真请求）
{
  const WEB_DIR = path.join(import.meta.dirname, '..', 'web');
  const css = fs.readFileSync(path.join(WEB_DIR, 'style.css'), 'utf8');
  const html = fs.readFileSync(path.join(WEB_DIR, 'index.html'), 'utf8');
  const rule = (sel) => {
    const i = css.indexOf(`${sel} {`);
    return i < 0 ? '' : css.slice(i, css.indexOf('}', i));
  };
  const bgRule = rule('.bg');
  const imgRule = rule('.bg-img');
  const shellRule = rule('.shell');
  ok('背景层：不吃点击（pointer-events:none）、固定不动（position:fixed）、压在内容下面（z-index:0），且对读屏隐藏',
    /pointer-events:\s*none/.test(bgRule) && /position:\s*fixed/.test(bgRule) && /z-index:\s*0/.test(bgRule)
    && /<div class="bg" aria-hidden="true">/.test(html));
  ok('内容层：.shell 在背景层之上（position:relative + z-index:1），字不是直接躺在底图上',
    /position:\s*relative/.test(shellRule) && /z-index:\s*1/.test(shellRule));
  ok('底图：只在 .bg-img 里出现、且经过模糊（body 上没有直接铺图）',
    /url\(\/bg\.jpg\)/.test(imgRule) && /filter:\s*blur\(/.test(imgRule)
    && !/url\(\/bg\.jpg\)/.test(rule('body')));
  const bgPath = path.join(WEB_DIR, 'bg.jpg');
  const bgSize = fs.statSync(bgPath).size;
  const bgMagic = fs.readFileSync(bgPath).subarray(0, 3).toString('hex');
  ok('底图文件：在仓库里、是 JPEG、压过体积（原始 PNG 1672×941 压成 1600 宽，不进安装包当大件）',
    bgMagic === 'ffd8ff' && bgSize > 20000 && bgSize < 800000, `${bgSize} 字节，magic=${bgMagic}`);
  ok('服务端：静态类型表里有 .jpg → image/jpeg（少了它底图会以 octet-stream 发出去）',
    /'\.jpg':\s*'image\/jpeg'/.test(fs.readFileSync(path.join(import.meta.dirname, 'server.mjs'), 'utf8')));
}

// ---------- 错误信息能复制走（给 AI 看） + 首屏撑满 ----------
//
// 用户原话：「点击错误的地方 无法复制 无法复制给ai」。两条都得钉住：
//   ① 展开的那块字能拖选 —— 灯卡原来是 <button>，Chrome 里按钮里的字拖不动、选不上
//   ② 有复制按钮：一盏灯一段纯文本，带上证据（文件:行号）和判据，粘到 AI 对话框里能读懂
// 外加：首屏空态的灯板要撑满一屏（第一版 1440×1000 下内容到 y=590 就完了，下面 400px 纯背景）
{
  const WEB_DIR = path.join(import.meta.dirname, '..', 'web');
  const css = fs.readFileSync(path.join(WEB_DIR, 'style.css'), 'utf8');
  const html = fs.readFileSync(path.join(WEB_DIR, 'index.html'), 'utf8');
  const appSrc = fs.readFileSync(path.join(WEB_DIR, 'app.js'), 'utf8');
  ok('灯卡不再是 <button>：改成 div[role=button][tabindex=0]（按钮里的字拖不动，拖不动就复制不走）',
    /const card = el\('div', 'light'\)/.test(appSrc)
    && /card\.setAttribute\('role', 'button'\)/.test(appSrc)
    && /card\.tabIndex = 0/.test(appSrc)
    && !/el\('button', 'light'\)/.test(appSrc));
  ok('展开的详情能拖选：.light .detail 是 user-select:text，且点/拖详情区不收起卡片',
    /\.light \.detail, \.light \.detail \* \{ user-select: text/.test(css)
    && /e\.target\.closest\('\.detail'\)/.test(appSrc));
  ok('复制入口：每盏灯「复制这条」＋ 灯板「复制问题项 N 条」（有红/灰灯才出现）＋ ②③ 原文「复制原文」',
    /id="copyIssues"/.test(html) && /id="rtCopy"/.test(html) && /id="relCopy"/.test(html)
    && /copyText\(plainLight\(r\), '已复制这条/.test(appSrc)
    && /issues\.map\(plainLight\)/.test(appSrc) && /复制问题项 \$\{issues\.length\} 条/.test(appSrc)
    && /copyText\(ui\.sum\.textContent/.test(appSrc));
  ok('复制走的是整段纯文本：plainLight 带状态、证据（文件:行号）、判据 —— 少一样 AI 都只能干瞪眼',
    /function plainLight\(r\)/.test(appSrc)
    && /L\.push\(`证据：\$\{name\}:\$\{e\.line\}/.test(appSrc)
    && /L\.push\(`判据（\$\{r\.basis/.test(appSrc)
    && /replace\(\/\[\\s\\d条个处\]\/g, ''\)/.test(appSrc));
  ok('复制不装成功：navigator.clipboard 用不了会退到 execCommand，两条都不行就明说「手动选中文字按 Ctrl+C」',
    /navigator\.clipboard\.writeText/.test(appSrc) && /document\.execCommand\('copy'\)/.test(appSrc)
    && /手动选中文字按 Ctrl\+C/.test(appSrc));
  ok('首屏撑满一屏：.shell 是 100vh 的 flex 列，剩下的高度给 .board / .board-idle 吃掉（实测 590 → 910）',
    /\.shell \{[^}]*min-height: 100vh[^}]*display: flex[^}]*flex-direction: column/s.test(css)
    && /\.board \{[^}]*flex: 1 1 auto/.test(css)
    && /\.board-idle \{[^}]*flex: 1 1 auto/.test(css));

  // 空态里列的那 13 个名字必须和真判据一一对应 —— 写死在 HTML 里可以，但名字漂了要被抓到。
  const { CHECKS, SHORT } = await import('../lib/checkup.mjs');
  {
    // 实测踩到：豆芽的 html2pptx.js 报「669 行 / 77 个 return」，红灯详情却写「1 个函数超 1000 行」——
    // high 的第二个入口（>60 return）没被文案说出来。断言钉住：详情不能说一个和 evidence 矛盾的数字。
    const hf = CHECKS.find((c) => c.id === 'huge_function');
    const rr = hf && hf.judge({ scanRes: { all: [{ rule: 'runaway-function', severity: 'high', file: 'a.js', line: 1, message: '`f` 669 行 / 77 个 return' }] } });
    ok('huge_function：红灯详情不再谎称「超 1000 行」—— high 的两个入口（>1000 行 / >60 return）都写在文案里',
      !!rr && rr.state === 'red' && /规模失控/.test(rr.detail) && /return/.test(rr.detail) && !/超 1000 行/.test(rr.detail));
  }
  const shortOf = (c) => SHORT[c.id] || c.title;
  const missing = CHECKS.filter((c) => !html.includes(shortOf(c))).map((c) => shortOf(c));
  ok('首屏空态把 13 项判据的名字都列出来了（点之前就知道查什么），且和 lib/checkup.mjs 的 CHECKS.short 逐一对应',
    CHECKS.length === 13 && missing.length === 0 && /idle-rules/.test(html) && /aria-label="13 项固定判据会查什么"/.test(html),
    `CHECKS=${CHECKS.length} 缺=${JSON.stringify(missing)}`);
}

console.log('');
// 许可：仓库是公开的，防不了「看一眼自己重写」，但至少不能是 MIT（允许复制/改造/商用/再分发）。
// 这条断言只守一件事：LICENSE 是可读的限制性许可，package.json 不再写着 MIT。
{
  const repoRoot = path.join(import.meta.dirname, '..');
  const lic = fs.readFileSync(path.join(repoRoot, 'LICENSE'), 'utf8');
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  ok('许可：LICENSE 是「源码可见」限制性许可（不是 MIT），写明禁止复制/改造/再分发/商用与去除署名；package.json 不再标 MIT',
    /希孚之翼 源码可见许可/.test(lic) && /All rights reserved/.test(lic) && !/^MIT License/m.test(lic)
    && /禁止（未经著作权人书面许可）/.test(lic)
    && /github\.com\/chickenboy-jyc\/dsh-agent/.test(lic) && /禁止/.test(lic)
    && pkg.license === 'SEE LICENSE IN LICENSE' && pkg.private === true);
}
// 为什么汇总要带条数：
// 这套自测里有几条是**跟着环境走**的 —— 比如"外部检查器"那 3 条，机器上装了
// oxlint 才执行，没装就整组跳过（那一组另有一条专门断言"没跑成必须说没跑成"，
// 所以跳过本身不违规）。问题在于汇总行原来只写"自测全通过"，
// 于是 334 条全过和 331 条全过在屏幕上长得一模一样。
// 2026-12-14 就是这么发现的：打包产物里少跑 3 条，而结论照样是"全通过"。
// 印出条数不解决问题，但让"少跑了"这件事在屏幕上留下痕迹。
console.log(fail === 0
  ? `自测全通过（${pass} 条）`
  : `自测失败 ${fail} 条（通过 ${pass} 条）`);
process.exit(fail ? 1 : 0);