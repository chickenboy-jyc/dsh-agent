// 主干编排：五个阶段固定死，模型只在两个点上出现。
//
// 为什么不让它自由规划（ReAct 循环）：
//   长链路全靠自主规划就是赌概率。上下文越滚越脏、错误越合越大、token 越烧越多，
//   而且停下来的时候你无法解释它为什么走了那条路。
//
// 这里的分工：
//   阶段 0  拆分任务域     ← 模型（这是真推理，编排写不出来）
//   阶段 1  选检查策略     ← 模型（但要过结构校验：只能从白名单里选）
//   阶段 2  执行           ← 代码（确定性，工具不思考）
//   阶段 3  两层校验       ← 代码（入参 reject/retry 分流、出参可信度分级）
//   阶段 4  汇总解释       ← 模型（只解释已有结论，不许新增结论）
//
// "主干稳定，分支灵活" 落在具体位置上：
//   主干 = 五个阶段不能跳、不能多、顺序不能变
//   灵活 = 每个域用什么策略、报告怎么说，模型定

import path from 'node:path';
import fs from 'node:fs';
import { Trace } from './trace.mjs';
import { validateArgs, validateResult, decideAfterGuard } from './guards.mjs';
import { askJson } from './dsh-driver.mjs';

// 域 → 真实规则 ID / 工具 的映射，从传入的 catalog 上取。
// 不在这里 import CATALOG：编排不该知道"有哪些能力"，
// 那是调用方注入的配置。编排只负责"按配置执行，并且不给模型改配置的机会"。
//
// 唯一的例外是 uncoveredRules：它要回答"引擎有的规则里，哪些没被目录覆盖"。
// 这必须查引擎本身，用注入的 catalog 答不了（catalog 就是被查的那一方）。
// 所以这一处从工具层取，且只取断言，不取配置。
import { uncoveredRules } from '../tools/index.mjs';

function rulesForCapability(catalog, capability) {
  const c = catalog?.find(x => x.id === capability);
  return c?.rule ? [c.rule] : null;
}
function toolForCapability(catalog, capability) {
  return catalog?.find(x => x.id === capability)?.tool || null;
}

// ---------- 域的合法形状 ----------
// 拆分任务域是模型做的，但拆出来的东西必须满足这个形状。
// 这一层校验的意义：模型可以自由拆，但不许拆出"其他"这种垃圾桶，
// 也不许拆出一个无法判定"查完了没有"的域。
export const DOMAIN_SCHEMA = {
  type: 'object',
  properties: {
    domains: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        properties: {
          id: { type: 'string', pattern: '^[a-z][a-z0-9_]{1,30}$' },
          question: { type: 'string', minLength: 6 },
          doneWhen: { type: 'string', minLength: 4 },
          capability: { type: 'string' },
        },
        required: ['id', 'question', 'doneWhen', 'capability'],
      },
    },
  },
  required: ['domains'],
};

const BANNED_DOMAIN_IDS = new Set(['other', 'misc', 'etc', 'general', 'others', 'rest']);

export function validateDomains(parsed) {
  if (!parsed || !Array.isArray(parsed.domains)) {
    return { ok: false, code: 'NO_DOMAINS', detail: '模型没给出 domains 数组' };
  }
  if (parsed.domains.length === 0) {
    return { ok: false, code: 'EMPTY_DOMAINS', detail: 'domains 是空数组 —— 拆不出域等于没拆' };
  }
  if (parsed.domains.length > 8) {
    return { ok: false, code: 'TOO_MANY_DOMAINS', detail: `拆了 ${parsed.domains.length} 个域。超过 8 个说明没在拆域，是在列清单` };
  }

  const ids = new Set();
  for (const d of parsed.domains) {
    // 元素本身先要是个对象。
    // 模型返回 {"domains":[null]} 时，下面每一行 d.id 都会 TypeError ——
    // 而那个异常会从校验函数里逃出去，把整个运行崩掉（trace 连 final 都没有）。
    // 校验器自己不许崩：它存在的意义就是把脏数据挡在门外，不是被脏数据打死。
    if (!d || typeof d !== 'object' || Array.isArray(d)) {
      return { ok: false, code: 'BAD_DOMAIN_ITEM', detail: `domains 里有一个不是对象：${JSON.stringify(d)}` };
    }
    if (!/^[a-z][a-z0-9_]{1,30}$/.test(d.id || '')) {
      return { ok: false, code: 'BAD_ID', detail: `域 id 不合法：${d.id}` };
    }
    if (BANNED_DOMAIN_IDS.has(d.id)) {
      return { ok: false, code: 'JUNK_DOMAIN', detail: `出现了垃圾桶域「${d.id}」。每个域必须能被单独判定完成，垃圾桶不行` };
    }
    if (ids.has(d.id)) {
      return { ok: false, code: 'DUP_ID', detail: `域 id 重复：${d.id}` };
    }
    ids.add(d.id);
    if (!d.question || d.question.length < 6) {
      return { ok: false, code: 'WEAK_QUESTION', detail: `域「${d.id}」的 question 太短，说不清要查什么` };
    }
    if (!d.doneWhen) {
      return { ok: false, code: 'NO_DONE_CRITERIA', detail: `域「${d.id}」没写 doneWhen。没有完成判据的域会无限查下去` };
    }
    // "没写"和"写了但等于没写"必须分开报。
    // 实测踩到：写 doneWhen: "跑完" 被判 NO_DONE_CRITERIA，报的是"没写 doneWhen" ——
    // 明明写了。人照着这句去补，会补到已经存在的东西上。
    if (String(d.doneWhen).trim().length < 4) {
      return { ok: false, code: 'WEAK_DONE_CRITERIA', detail: `域「${d.id}」的 doneWhen 是「${d.doneWhen}」，太短：要说清查到什么程度算查完` };
    }
  }
  return { ok: true };
}

// ---------- 阶段 0 ----------
export const SPLIT_PROMPT = (goal, catalog) => `你是任务域拆分器。只做一件事：把任务拆成互不重叠、各自可判完成的域。

任务：${goal}

可用的检查能力（capability 只能填下面这些 id，不要发明，不要改写大小写和分隔符）：
${catalog.map(c => `- ${c.id}：${c.title}（${c.what}）`).join('\n')}

规则：
1. 每个域必须能用一句话说清"要回答什么问题"。
2. 每个域必须写 doneWhen：满足什么条件算查完了。
3. capability 必须原样抄上面列表里的 id。你不负责决定"用什么规则查"，只负责决定"要查哪几件事"。
4. 同一个 capability 不要拆成两个域。目录里有几项、任务关心几项，就拆几个域。
5. 不许出现 other / misc / 其他 这种垃圾桶域。
6. 域数量 1-8 个。想拆更多说明你在列清单，不是在拆域。
7. 只输出 JSON，不要解释。

输出格式：
{"domains":[{"id":"snake_case","question":"要回答的问题","doneWhen":"完成判据","capability":"上面列表里的 id"}]}`;

// ---------- 阶段 1 ----------
export const PLAN_PROMPT = (domain, tools, ruleIds) => `为一个检查域选择工具与参数。只输出 JSON。

域：${domain.id}
要回答：${domain.question}
完成判据：${domain.doneWhen}

可用工具：
${tools.map(t => `- ${t.id}：${t.desc}\n  参数：${JSON.stringify(t.schema.properties)}\n  必填：${(t.schema.required || []).join(', ') || '无'}`).join('\n')}

${ruleIds?.length ? `scan_rules 的 only 参数只能填这些规则 ID（原样，不要改写）：
${ruleIds.map(r => `- ${r}`).join('\n')}
` : ''}
规则：
1. 只能选上面列出的工具。
2. 参数必须符合该工具的参数声明，不要加未声明的字段。
3. 一次只选一个工具。
4. 输出 {"tool":"工具id","args":{...},"why":"为什么选它（一句话）"} 或 {"giveUp":"放弃原因"}。
   giveUp 只在"现有工具完全无法回答这个域"时使用。`;

// ---------- 阶段 4 ----------
export const SUMMARIZE_PROMPT = (goal, domainResults) => `把检查结果整理成给人看的结论。

原始任务：${goal}

各域结果（已通过工具层校验，未通过的不在这里）：
${domainResults.map(d => `【${d.id}】${d.question}
  状态：${d.status}
  ${d.status === 'ok' ? `证据：${JSON.stringify(d.evidence).slice(0, 600)}`
    : d.status === 'clean' ? '结果：这条查过了，没有发现此类问题'
    : `原因：${d.reason}`}`).join('\n\n')}

规则（必须遵守）：
1. 只解释上面的数据，**不许新增任何未在此列出的发现**。
2. 状态为 failed / empty 的域，写成"没查到"或"查不了"，不许推测。
   状态为 clean 的域，写成"已检查，未发现"，**不许把它说成"没查到"**。
3. 每条结论必须能指回具体一个域。
4. 最多 5 条结论。

输出 JSON：{"verdict":"能上/有条件上/不能上","conclusions":[{"domain":"域id","text":"结论"}],"gaps":["这次没覆盖到的"]}`;

// ---------- 阶段 4 的第二层：汇总输出也要校验 ----------
//
// 这是整套东西里最后一个被漏掉的缺口，也是最讽刺的一个：
// 前面给每个工具都加了入参/出参两层防护，唯独"模型自己说的话"只有一层 JSON 类型校验，
// 没有任何语义校验。prompt 里写着"不许新增未列出的发现""每条结论必须能指回一个域"，
// 但那只是写在纸上的字 —— 模型不理它，代码也照单全收。
//
// 实测（mock 剧本故意让模型撒谎）：只跑了一个域、只扫出 1 条问题，
// 模型返回的却是「一个根本不存在的域 + 凭空断定 17 处异常 + 判定不能上」，
// 而 status 依然是 ok，前端会把这些原样画给用户看。
//
// 所以这里补三件事，一件比一件硬：
//   1. 结论指向的域必须是本次真跑过的 —— 编造域直接丢弃
//   2. 判定必须由证据推得出来 —— 模型的判定只作参考，不一致以证据为准
//   3. 全丢光了就走确定性兜底 —— 不让一个空壳报告冒充结论
const VERDICT_ORDER = { '能上': 0, '有条件上': 1, '不能上': 2 };

// 从证据里能推出的最好判定。
// 依据只有一条：findings 的 severity（critical 才拦发布，这是 shipcheck 的既有语义）。
export function deriveVerdict(domainResults) {
  const usable = domainResults.filter(d => d.status === 'ok' || d.status === 'clean');
  if (usable.length === 0) return { verdict: '不能上', why: '没有任何域产出可信结果' };

  let critical = 0, high = 0, other = 0;
  for (const d of usable) {
    if (!Array.isArray(d.evidence)) continue;
    for (const x of d.evidence) {
      const s = x && x.severity;
      if (s === 'critical') critical += 1;
      else if (s === 'high') high += 1;
      else other += 1;
    }
  }

  if (critical > 0) return { verdict: '不能上', why: `${critical} 处可证必错` };

  // skipped 不算"没查成"。
  // 区分这两种很重要："工具跑失败了"意味着本该查而没查成，是覆盖缺口；
  // "这个检查在当前场景不成立"（比如要看 diff 才成立、而这次是整项目扫描）
  // 不是缺口，把它算成缺口会让报告说"最主要的缺口"，而那个缺口根本不该存在。
  // 喊不存在的缺口，跟漏报一样有害 —— 它会让人去补一件不必补的事。
  const failed = domainResults.filter(d => d.status === 'failed').length;
  const skipped = domainResults.filter(d => d.status === 'skipped').length;
  if (high > 0) return { verdict: '有条件上', why: `${high} 处会让失败不留痕` };
  if (other > 0) return { verdict: '有条件上', why: `${other} 处非阻断问题` };
  if (failed > 0) return { verdict: '有条件上', why: `${failed} 个域是不确定因素（工具没给出判定，原因见缺口清单），不能算全绿` };
  if (skipped > 0) return { verdict: '能上', why: `${usable.length} 个域已检查未发现问题；${skipped} 个域在当前场景不适用` };
  return { verdict: '能上', why: `${usable.length} 个域已检查，未发现问题` };
}

// 结论里的数字必须有出处。
//
// 实测两件事，方向正好相反，必须同时满足：
//   ① 假数字：证据只有 1 条问题，模型写「凭空断定有 17 处未捕获异常」—— 拦
//   ② 真数字：模型写「runStages 已长到 305 行、23 个分支、8 个 return、嵌套深度 6」，
//      而证据里那条 finding 就是这个内容 —— 这是最值钱的一句，绝不能拦
//
// 第一版判据是"结论里的数字 <= 证据条数"，于是 ② 里那个「8 个 return」
// 被当成"谎报条数"整条删掉 —— 把真话当假话删了，比放过假话更坏：
// 放过假话人还能看证据核对，删掉真话人什么都不知道。
//
// 所以判据换成"数字有没有出处"：要么等于证据条数，要么在证据原文里出现过。
// 证据是 JSON，行号/行数/分支数/return 数全在里面，引用细节会被认出来；
// 凭空编的数字不在里面，拦得住。
function numbersPlausible(text, evidence) {
  if (!Array.isArray(evidence)) return true;
  const findings = evidence.filter(x => x && x.severity);
  if (findings.length === 0) return true;

  const haystack = JSON.stringify(findings);
  const claimed = [...String(text).matchAll(/(\d+)\s*(?:处|条|个)/g)].map(m => Number(m[1]));
  if (claimed.length === 0) return true;
  return claimed.every(n => n === findings.length || haystack.includes(String(n)));
}

// 把证据压成一句人话。
//
// 原来这里写的是 JSON.stringify(evidence).slice(0,150) —— 三个问题叠在一起：
//   ① 150 字符正好切在 JSON 中间，末尾留下 `,"sev` 这种半截，比不给更误导
//   ② 整段没有空格，浏览器找不到换行点，于是长句直接顶出卡片（页面实测溢出 613px）
//   ③ 绝对路径 + 整个 why 字段全塞进去，真正有用的 rule 和行号反而被淹掉
// 证据本来是给人看的：规则名、严重度、文件:行、一句话结论，够了。
export function evidenceDigest(evidence, max = 3) {
  const items = Array.isArray(evidence) ? evidence : [];
  if (items.length === 0) return '（工具返回 0 条，已自证确实扫过）';

  const one = (e) => {
    if (!e || typeof e !== 'object') return String(e).slice(0, 40);
    const rule = e.rule || e.id || '';
    const sev = e.severity ? `[${e.severity}]` : '';
    const file = e.file ? path.basename(String(e.file)) : '';
    const where = file ? `${file}${e.line ? ':' + e.line : ''}` : '';
    // 截断会留下孤零零的「（」「/」，读的人会以为后面还有话被吞了。
    // 与其留半句，不如断在干净的地方 —— 反正完整的 message 在证据里，回放能看到。
    const what = String(e.message || e.msg || '')
      .replace(/\s+/g, ' ').trim().slice(0, 40)
      .replace(/[（(\/、,，:：·\s]+$/, '');
    const parts = [rule + sev, where, what].filter(Boolean);

    // 认得出来的字段一个都没有时，别返回空串。
    // 实测：impact_of_change 的 evidence 是 [{ text: "..." }]（自由文本），
    // 上面几个字段全取不到 → 返回 ''，页面上显示成「原始证据 （模型未单独解释）」，
    // 括号里空白，看着像"工具没给证据"，其实有内容 —— 空串比 JSON 砖头更误导。
    if (parts.length === 0) {
      const firstStr = Object.values(e).find(v => typeof v === 'string' && v.trim());
      return firstStr
        ? firstStr.replace(/\s+/g, ' ').trim().slice(0, 60)
        : '（这条证据没有可读字段）';
    }
    return parts.join(' ');
  };

  const head = items.slice(0, max).map(one).join('；');
  const rest = items.length > max ? `；等共 ${items.length} 条` : '';
  return head + rest;
}

// 给工具的参数里那个 path，到底该填什么？
//
// 这件事翻过两次车，方向正好相反，所以现在按工具声明分两种：
//
//   ① 一开始是 `args.path || target`（模型给了就听模型的）。
//      实测：模型给相对路径 "ai-guide.js"，进程 cwd 在 dsh-agent 下，
//      工具报"路径不存在"，两个域直接失败 —— 报告上看着像"代码有问题查不了"。
//
//   ② 于是改成"无条件覆盖成 target"。又翻车：
//      change_blast_radius 这种域要的是"改动所在函数有多大"，模型规规矩矩给了
//      lib/orchestrator.mjs，被覆盖成目录，impact.mjs 读目录抛 EISDIR，
//      域失败，报告写"工具执行报错"。人拿着这个去修工具 —— 工具没毛病，
//      是编排把一个正确的参数改坏了。
//
// 结论：路径的语义是工具的事，由工具自己声明（pathScope），编排照声明办：
//   'root'   → 路径指"要检查的根"，一律注入 target（扫描本来就该从根往下走）
//   'inside' → 路径指"根之下的某个文件"，保留模型的选择，只解析、只查越界
//
// 越界不静默夹回 target：夹回去等于把"模型指错了文件"变成"查了个不相干的"，
// 结论照样输出，人完全看不出查错了对象 —— 静默纠错比报错危险。
export function resolveToolPath(tool, args, target) {
  if (!tool?.schema?.properties?.path) return { ok: true, args };

  if (tool.pathScope !== 'inside') {
    const note = args.path && args.path !== target
      ? `模型给了路径 ${args.path}，已用编排注入的 ${target} 覆盖`
      : null;
    return { ok: true, args: { ...args, path: target }, note };
  }

  if (!args.path) {
    return { ok: false, reason: `${tool.id} 要的是具体文件的路径，模型没给` };
  }

  // 「根」是什么，要按 target 的实际形态定。
  //
  // 实测踩到（真实模式跑出来的，不是构造的）：
  //   target = ...\fixtures\known-bugs.mjs（一个文件）
  //   模型给 fixtures\known-bugs.mjs（相对路径）
  //   原来直接 path.resolve(target, args.path) →
  //     ...\fixtures\known-bugs.mjs\fixtures\known-bugs.mjs
  //   一个必然不存在的路径。工具报"路径不存在"，因为没有 code 又归成
  //   TOOL_ERROR / 工具坏 → 重试一次（参数一模一样，还是错）→
  //   报告里多一条"change_impact_audit 没查到"的缺口。
  //   缺口是自己造出来的，却写成了"工具报路径错误"。
  //
  // target 是文件时，根是它所在的目录；是目录时，根就是它自己。
  let targetStat = null;
  try { targetStat = fs.statSync(target); } catch { /* target 自己就不存在 */ }
  const targetIsFile = !!targetStat && targetStat.isFile();
  const root = targetIsFile ? path.dirname(target) : target;

  // target 自己都不存在时，不再用"存不存在"去推断模型输入的对错 ——
  // 那时候连根是什么都说不准，硬判只会把"目标路径打错"这一件事
  // 误报成"工具参数错"。这种情况交给工具层：它抛的 PATH_NOT_FOUND 带 code，
  // 会被归成参数错，报告里也说得清楚。
  const canProbe = !!targetStat;

  // 目标本身就是文件、模型给的相对路径又正好指回它自己（basename 相同）→ 它就是 target。
  // 这不是"静默纠错成别的文件"，指的仍是要检查的那个文件，所以只加 note 说明。
  // 不加这一条，凡是"目标给单个文件"的场景，模型几乎必然按相对路径回填，
  // 于是这一类域每次都白丢。
  if (targetIsFile && !path.isAbsolute(args.path)
      && path.basename(args.path) === path.basename(target)) {
    return {
      ok: true,
      args: { ...args, path: target },
      note: `${args.path} 指的就是目标文件本身，解析为 ${target}`,
    };
  }

  // 目标是一个文件的时候，合法路径只有这一个文件。
  //
  // 实测（2026-12-12 两次真实运行）：目标给的是 fixtures\known-bugs.mjs，
  // 模型却按整个仓库的视角回填 lib\checkup.mjs —— 那个文件在目标目录下不存在，
  // 域失败，报告写"change_blast_radius 查不了"。两次运行都一样。
  //
  // 这里跟"② 无条件覆盖成 target"那个坑不冲突：那次 target 是**目录**，
  // 模型给的是被改的那个文件，覆盖它等于把一个正确的参数改坏。
  // 而 target 是文件时，合法的输入集合就只有这一个元素 —— 不是猜，是范围本身就只有一个。
  // 照模型给的去查，只会得到一份"目标之外的某个文件"的结论，那比不查更糟。
  if (targetIsFile) {
    return {
      ok: true,
      args: { ...args, path: target },
      note: `本次目标是单个文件，模型给的 ${args.path} 收回到目标文件 ${target}`,
    };
  }

  // 解析完先看存不存在。不存在的话，再试一次"按当前工作目录解析"。
  //
  // 为什么要多这一步：模型给路径的参照系是它看到的项目结构（大致等于进程 cwd），
  // 不是 target 这个目录。target 指到子目录时会再拼一层，于是
  //   target = ...\dsh-agent\fixtures，模型给 fixtures\known-bugs.mjs
  //   → ...\fixtures\fixtures\known-bugs.mjs（不存在）
  // 原来的做法是直接把这种"必不存在"的路径丢给工具，工具报错、报告写"工具执行报错"。
  //
  // 兜底解析**只在第一解必然不存在时才启用**，而且要求落在 root 之内，
  // 并且一定写进 trace —— 这不是静默改参数，是把"这层目录前缀重复了"这件事说清楚。
  let abs = path.resolve(root, args.path);
  let pathNote = null;

  // 越界一律拒绝，存在的也拒绝。
  //
  // 这里只有一条规矩：报告里的结论必须说的是 target 范围内的代码。
  // 放它过去"反正真实存在"，换来的是结论里出现一个用户没让我看的文件里的行号 ——
  // 他会以为那是自己目标里的问题。宁可这个域报"越界"，也不要一份指错对象的结论。
  const relRoot = path.relative(root, abs);
  if (relRoot.startsWith('..') || path.isAbsolute(relRoot)) {
    return { ok: false, reason: `路径越出目标范围：${args.path}` };
  }

  let absStat = null;
  try { absStat = fs.statSync(abs); } catch { /* 下面兜底 */ }

  if (canProbe && !absStat) {
    const byCwd = path.resolve(process.cwd(), args.path);
    const relCwd = path.relative(root, byCwd);
    const insideRoot = relCwd === '' || (!relCwd.startsWith('..') && !path.isAbsolute(relCwd));
    let cwdStat = null;
    try { cwdStat = fs.statSync(byCwd); } catch { /* 两条都不存在 */ }
    if (cwdStat && insideRoot) {
      abs = byCwd;
      absStat = cwdStat;
      pathNote = `${args.path} 在 ${root} 下拼出来的路径不存在，按工作目录解析为 ${abs}`;
    }
  }

  if (canProbe && !absStat) {
    return {
      ok: false,
      reason: `工具 ${tool.id} 要的路径不存在：${args.path}（已解析为 ${abs}）。`
        + '这是参数错，不是工具坏 —— 换一个真实存在的文件重试才有意义。',
    };
  }

  // inside 类工具要的是"某个文件 + 文件里的行号"。
  // 给它一个目录，不是它做错了，是这件事在这个场景下不成立 ——
  // 比如 change_impact 要回答"改的这几行落在多大的函数里"，
  // 而整项目扫描根本没有"改的这几行"这个输入。
  //
  // 所以要标 skipped（当前场景不适用），不能标 failed（没查成）。
  // 标 failed 会让判定说"有域没查成"，报告还会说"这是本次最主要的缺口"——
  // 而那个"缺口"根本不存在，去了也补不出来。喊不存在的缺口会让人白跑一趟。
  if (absStat && absStat.isDirectory()) {
    return {
      ok: false,
      skipped: true,
      reason: `${tool.id} 需要"单个文件 + 文件里的具体行号"，当前目标是整个项目，没有改动行信息 —— 这个检查在当前场景不成立`,
    };
  }

  return {
    ok: true,
    args: { ...args, path: abs },
    note: pathNote || (abs !== args.path ? `${args.path} 已解析为 ${abs}` : null),
  };
}

// 覆盖度核对：能力目录里有几类，就必须有几类被查。
//
// 这条是拿"扫自己"验出来的，而且是最难看的一次：
// 同一个目标连跑两轮，两轮都只拆出 4 个域，都**没有** type_misuse ——
// 而 type-misuse 是唯一能产出 critical（静态可证必错）的规则。
// 意味着"不能上"这个最重的判定，取决于模型那天有没有想起这一类。
// 扫埋雷样本那次它想起来了（拆出 6 个域，含 static_type_errors），
// 于是同一份代码在不同轮次能得出不同严重程度的结论 —— 这就不叫体检了。
//
// 拆域该由模型做（那是真推理：怎么分组、怎么问问题），
// 但"查哪几类"不该由它决定 —— 那是能力目录的事，是固定的。
// 漏掉的那类由代码补一个域，并标 autoAdded，好在报告里说清楚。
export function fillMissingCapabilities(domains, catalog) {
  const withRule = (catalog || []).filter(c => c.rule);
  const covered = new Set(domains.map(d => d && d.capability).filter(Boolean));
  const added = [];
  for (const c of withRule) {
    if (covered.has(c.id)) continue;
    added.push(c.id);
    domains.push({
      id: c.id,
      question: `${c.title}：${c.what}`,
      doneWhen: `这条规则跑完并给出结论（${c.rule}）`,
      capability: c.id,
      autoAdded: true,
    });
  }
  return { domains, added };
}

// 从一段结论里抠出它提到的行号。
//
// 判"这条证据说没说过"只能靠行号：模型不会逐字复述 message，
// 但它一定会带位置（"L33 是空 catch" / "第 33 行" / ":33"）。
// 区间写法（L33-73）要展开成 33..73，否则模型一句"L33-73 这一段全是空 catch"
// 会被当成只提了 33，然后把 34~73 全补一遍 —— 补全是重复，重复也是噪音。
export function extractMentionedLines(text) {
  const out = new Set();
  const s = String(text || '');

  const pushRange = (a, b) => {
    const lo = Math.min(a, b);
    const hi = Math.max(a, b);
    // 区间上限：写错了（比如 L1-9999）不许把内存撑爆
    if (hi - lo <= 5000) {
      for (let n = lo; n <= hi; n++) out.add(n);
    } else {
      out.add(a); out.add(b);
    }
  };

  // ① 带前缀的：L633 / 第 633 行 / :633，可带区间
  const prefixed = /(?:L|第|:)\s*(\d{1,6})(?:\s*[-–~到]\s*(\d{1,6}))?/g;
  let m;
  while ((m = prefixed.exec(s)) !== null) {
    if (m[2]) pushRange(Number(m[1]), Number(m[2]));
    else out.add(Number(m[1]));
  }

  // ② 不带前缀的区间，但后面必须跟"行"字：`633–981 行` / `633-981行`。
  //
  // 为什么必须单列这一条（实测踩过）：模型爱写「633–981 行，349 行、27 个分支」，
  // 区间两端都没有 L/第/冒号前缀，① 一个都认不出来，
  // 于是「明明解释了」被判成「完全没解释」，补出一条重复结论 ——
  // 报告上同一个 runStages 出现两次，还写着"模型只解释了 0 处"。
  // 那不是漏报，那是把说过的话当成没说，比漏报更让人不信。
  //
  // 为什么要求后面跟"行"：不跟的话 `2026-12-10` 这种日期也会被当成区间，
  // 往 out 里塞一堆无意义的行号，反而可能掩盖真正的漏报。
  const bareRange = /(\d{1,6})\s*[-–~到]\s*(\d{1,6})\s*行/g;
  while ((m = bareRange.exec(s)) !== null) {
    pushRange(Number(m[1]), Number(m[2]));
  }

  return out;
}

// 对账单：能力目录 → 域 → 证据 → 结论，四层串成一张表。
//
// 为什么要有这么一张表：
// 前面每个漏洞都是同一个形状 —— 某一层悄悄断了，而外面看不出来。
//   L1 能力目录有 5 类，模型只拆 4 个域  → 整类检查消失（type_misuse 连丢三轮）
//   L2 域有了，工具跑失败了            → 报告写"工具报错"，其实是参数错
//   L3 域 ok，证据 4 条                → 模型只说 1 条，另 3 条无声无息
//   L4 结论有了，但指向别的域           → 编造，已拦
// 每一处我都是"事后才想到去核对"发现的。那说明它们不该靠我想，该由代码对账。
//
// 这张表逐行回答四个问题：这一类查了吗 / 谁查的 / 查到几条 / 说了几条。
// 任何一问答不上来，这一行就带 gap，报告里必须出现 —— 不是我去翻，是它自己报。
//
// 纯函数，不碰 trace、不调模型，所以能单独测（含"故意漏一层看它报不报"）。
//
// 关于 filled：那些"模型没说、代码补上"的行号，必须**作为数据传进来**，
// 不能让这里去解析补全生成的文本。第一版就是让它自己解析，
// 于是补全写的是"另有 4 处…L44、L60、L76 等"，它只数出 3 个行号，
// 反过来说"还有 1 条没解释"——报告上同时出现"已补上 4 处"和"还有 1 条没解释"，
// 两句话互相打架。让检查器去猜自己生成的文本，等于把同一个毛病换个位置再犯一次。
export function buildCoverageLedger(catalog, domains, domainResults, conclusions, filled = {}) {
  const rows = [];
  const byDomain = new Map((domainResults || []).map(d => [d.id, d]));
  const byCapability = new Map();
  for (const d of (domains || [])) {
    if (d && d.capability) byCapability.set(d.capability, d);
  }

  // 每个域被结论提到哪些行
  const said = new Map();
  for (const c of (conclusions || [])) {
    if (!said.has(c.domain)) said.set(c.domain, new Set());
    const set = said.get(c.domain);
    for (const n of extractMentionedLines(c.text)) set.add(n);
  }

  for (const cap of (catalog || []).filter(c => c.rule)) {
    const dom = byCapability.get(cap.id) || null;
    const res = dom ? byDomain.get(dom.id) : null;
    const evs = Array.isArray(res?.evidence) ? res.evidence : [];
    // clean 是"查了没有"，证据是空字符串，条数记 0 但状态合格
    const status = res ? res.status : (dom ? 'not_run' : 'no_domain');

    // 证据里带行号的才参与 L4 对账；不带行号（自由文本）没法匹配
    const withLine = evs.filter(e => e && Number.isFinite(Number(e.line)) && Number(e.line) > 0);
    const saidSet = said.get(dom?.id) || new Set();
    const filledSet = new Set((filled[dom?.id] || []).map(Number));
    const mentionedByModel = withLine.filter(e => saidSet.has(Number(e.line))).length;
    const filledByCode = withLine.filter(e => !saidSet.has(Number(e.line)) && filledSet.has(Number(e.line))).length;
    // 账面上已解释的 = 模型说的 + 代码补的。剩下的才是真没人管。
    const accounted = mentionedByModel + filledByCode;

    const row = {
      capability: cap.id,
      title: cap.title,
      rule: cap.rule,
      domain: dom ? dom.id : null,
      autoAdded: !!(dom && dom.autoAdded),
      status,
      evidenceCount: evs.length,
      evidenceWithLine: withLine.length,
      mentioned: accounted,
      mentionedByModel,
      filledByCode,
      gaps: [],
    };

    // 逐层对账，断在哪层说哪层
    if (!dom) {
      row.gaps.push(`${cap.title}（${cap.id}）这一类没有任何域认领 —— 本次完全没查`);
    } else if (status === 'failed') {
      row.gaps.push(`${cap.title}（${cap.id}）是不确定因素（工具没给出判定）：${res.reason || '未知原因'}`);
    } else if (status === 'skipped') {
      // 不适用不是缺口 —— 记下来让报告能说清，但不能算"没查干净"。
      // 算成缺口的话，整项目扫描会永远"不 complete"，而那个缺口补不出来。
      row.skipped = true;
      row.skipReason = res.reason || '';
    } else if (status === 'ok' && evs.length === 0) {
      // ok 代表"有证据"。有证据却 0 条，说明出参校验或工具自证出了问题
      row.gaps.push(`${cap.title}（${cap.id}）报 ok 但 0 条证据 —— 这个 ok 不可信`);
    } else if (withLine.length > accounted) {
      // 只报"真没人管"的那些。模型漏但已被代码补上的，由 reconcileSummary 用更准的措辞说
      // （"共 4 处，只解释了 1 处，其余 3 处已补上"），这里再说一遍就是两个问题说成四个。
      //
      // 这里必须给出具体行号。实测：把域内补全故意弄坏后，报告只说
      // "证据 4 条，有 4 条既没被解释也没被补上 —— 账面对不上"，但不说哪 4 条。
      // 补全机制正常时它会逐条补上，一旦补全本身坏了（这恰恰最需要兜底），
      // 人就只能自己去翻证据。兜底要能让人直接动手，不能只说"有问题"。
      const lost = withLine
        .filter(e => !saidSet.has(Number(e.line)) && !filledSet.has(Number(e.line)))
        .map(e => `L${e.line}`);
      const miss = lost.length;
      const shown = lost.slice(0, 5).join('、') + (lost.length > 5 ? ` 等 ${miss} 处` : '');
      row.gaps.push(`${cap.title}（${cap.id}）证据 ${withLine.length} 条，有 ${miss} 条既没被解释也没被补上：${shown} —— 账面对不上`);
    }

    rows.push(row);
  }

  const broken = rows.filter(r => r.gaps.length > 0);
  return {
    rows,
    broken: broken.length,
    // 全绿 = 每一类都查了、查成了、而且每条证据都有人解释
    complete: broken.length === 0,
    // 只算"整类没查 / 没查成"，这两个是覆盖问题；"没解释"是表达问题，性质不同
    uncovered: rows.filter(r => r.status === 'no_domain' || r.status === 'not_run' || r.status === 'failed').length,
    unexplained: rows.filter(r => r.status === 'ok' && r.evidenceWithLine > r.mentioned).length,
    skipped: rows.filter(r => r.status === 'skipped').length,
  };
}

// 把对账单翻成人话，塞进缺口。
// 不直接倒表格：缺口是给人看的，人只需要知道"哪一类没查干净、差多少"。
export function ledgerGaps(ledger) {
  const out = [];
  for (const r of (ledger.rows || [])) {
    for (const g of r.gaps) out.push(g);
  }
  return out;
}

// 校验汇总输出。返回纠正后的报告 + 一份"改了什么"的清单（进 trace，可回放）。
export function reconcileSummary(sumData, domainResults) {
  const known = new Map(domainResults.map(d => [d.id, d]));
  const dropped = [];
  const conclusions = [];

  for (const c of (sumData && sumData.conclusions) || []) {
    const domain = c && c.domain;
    const text = c && c.text;
    if (!domain || !known.has(domain)) {
      dropped.push({ domain: domain || '(空)', why: '这个域本次没跑过，结论无处可溯', text: String(text || '').slice(0, 80) });
      continue;
    }
    if (!text || !String(text).trim()) {
      dropped.push({ domain, why: '结论是空的', text: '' });
      continue;
    }
    const d = known.get(domain);
    if (!numbersPlausible(text, d.evidence)) {
      dropped.push({ domain, why: `结论里的数量和证据对不上（证据只有 ${d.evidence.length} 条）`, text: String(text).slice(0, 80) });
      continue;
    }
    conclusions.push({ domain, text: String(text) });
  }

  const derived = deriveVerdict(domainResults);
  const modelVerdict = sumData && sumData.verdict;
  const corrected = modelVerdict !== derived.verdict;

  // 反向补全分两级：先补"整个域没说"，再补"域说了但漏了其中几条证据"。
  //
  // 第一级（域级）实测踩过：runaway 域明明扫出了问题，剧本只写了另外两个域的结论，
  // 于是报告里那个域凭空消失 —— 用户会以为"这个域没查"。
  //
  // 第二级（证据级）是拿埋雷样本验出来的，比第一级更隐蔽：
  // 一个域里 4 条吞异常，模型只挑第一条解释，剩下 3 条**静默消失**，
  // 而域状态是 ok、结论非空，从外面完全看不出漏了。
  // 实测：埋 8 处报 5 处，漏掉的 3 处正好是同一个域里被"合并成一句"的那些。
  // 一个域有 4 个问题只说 1 个，跟没查出来是一样的 —— 用户读到"只有 L33 一处空 catch"
  // 就真的去改那一行了。
  //
  // 判据用行号：结论里出现的行号算"提过"，没被提到的证据条目逐条补上。
  // 模型只写概括不写行号时，等于一条都没提 → 全部列出。宁可多说一遍，
  // 也不能少说三处：重复可以一眼扫过去，遗漏看不见。
  const covered = new Set();
  const mentionedLines = new Map(); // domain -> Set<行号>
  for (const c of conclusions) {
    covered.add(c.domain);
    if (!mentionedLines.has(c.domain)) mentionedLines.set(c.domain, new Set());
    const set = mentionedLines.get(c.domain);
    for (const n of extractMentionedLines(c.text)) set.add(n);
  }

  const unmentioned = [];   // 整个域没提
  const partial = [];       // 域提了，但这些证据条目没提
  const filledLines = {};   // domain -> 代码补上的行号（给对账单核账用，别让它猜文本）
  for (const d of domainResults) {
    if (d.status !== 'ok' && d.status !== 'clean') continue;

    if (!covered.has(d.id)) {
      unmentioned.push(d.id);
      conclusions.push({
        domain: d.id,
        text: d.status === 'clean'
          ? `${d.question}：已检查，未发现此类问题（模型未单独解释）`
          : `${d.question}：原始证据 ${evidenceDigest(d.evidence)}（模型未单独解释）`,
      });
      // 整个域没提，等于域里每条证据都靠补
      if (Array.isArray(d.evidence)) {
        filledLines[d.id] = d.evidence.map(e => Number(e && e.line)).filter(n => Number.isFinite(n) && n > 0);
      }
      continue;
    }

    if (d.status === 'clean') continue;
    const evs = Array.isArray(d.evidence) ? d.evidence : [];
    const said = mentionedLines.get(d.id) || new Set();
    const missed = evs.filter(e => {
      const ln = e && Number(e.line);
      // 没有行号的证据（比如 impact 域的自由文本）没法做行匹配，不参与这一级
      return Number.isFinite(ln) && ln > 0 && !said.has(ln);
    });
    if (missed.length === 0) continue;

    partial.push({ domain: d.id, missed: missed.length, total: evs.length });
    filledLines[d.id] = missed.map(e => Number(e.line));

    // 补多少要有限度。第一版是"漏几条补几条"，拿大文件一跑就翻车：
    // 一个域 260 条命中、模型只说 1 条，于是补出 259 条结论、判定面板 9867px。
    // 那不是"更诚实"，那是把报告变成日志 —— 人翻两屏就关了，等于什么也没给。
    //
    // 规则：漏 3 条以内逐条列（每条都有位置，可以直接去改）；
    // 超过 3 条就汇总一句 + 前 3 条位置，其余说清还有多少。
    if (missed.length <= 3) {
      for (const e of missed) {
        conclusions.push({
          domain: d.id,
          text: `同域另有一处未单独解释：L${e.line} ${String(e.message || e.rule || '').replace(/\s+/g, ' ').trim()}`,
        });
      }
    } else {
      const head = missed.slice(0, 3)
        .map(e => `L${e.line}`).join('、');
      conclusions.push({
        domain: d.id,
        text: `同域另有 ${missed.length} 处未单独解释（证据共 ${evs.length} 条）：${head} 等，完整清单见该域的原始证据`,
      });
    }
  }

  return {
    verdict: derived.verdict,
    modelVerdict,
    corrected,
    why: derived.why,
    conclusions,
    dropped,
    unmentioned,
    partial,
    filledLines,
    gaps: Array.isArray(sumData && sumData.gaps) ? sumData.gaps.filter(g => typeof g === 'string' && g.trim()) : [],
  };
}

// 编排主体：只做串联。
//
// 这个函数原来是 415 行，被自己的 runaway-function 规则扫到过 ——
// 一个专门抓"函数长到没法靠读代码验证"的工具，自己身上有一处。
// 查到了不修，那条规则就成了摆设，所以按原有的 `===== 阶段 N =====` 边界拆开。
// 拆的边界不是按行数硬切，是按"这一段的输入和输出分别是什么"：
//   阶段 0  → 拿到一份合格的域清单（或者一份失败的 report）
//   阶段 1-3 → 每个域产出一条 domainResult
//   阶段 4  → 拿到一份可解释的 report
// 三个边界本来就是三个不同的契约，混在一个函数里才需要靠注释分段去找。
//
// 下面这层 try 是最后一道兜底，不是可有可无的包装。
// 一个专门抓"静默失败"的工具，自己崩起来必须最响 ——
// 之前实测：模型返回 {"domains":[null]}，校验器 TypeError 逃出去，
// 结果是这次运行没有 final 事件、fd 没关、历史列表里状态是空的，
// 页面上只看到"跑了但没结果"。那正是它要去抓的那种故障，只是发生在它自己身上。
export async function run(opts) {
  const trace = new Trace(opts.runDir, {
    goal: opts.goal, target: opts.target, mode: opts.mode, toolCount: opts.tools.length,
  }, opts.onStep);
  try {
    return await runStages(trace, opts);
  } catch (e) {
    const why = `编排内部异常：${e && e.message ? e.message : String(e)}`;
    try { trace.error('orchestrator', why, { stack: String(e && e.stack || '').split('\n').slice(0, 3) }); } catch { /* 写不进也不能再抛 */ }
    return finish(trace, { verdict: '不能上', conclusions: [], gaps: [why] }, 'crashed');
  }
}

async function runStages(trace, { goal, target, tools, catalog, runDir, mode = 'real', mockScript = null }) {
  const t0 = Date.now();

  // 真实规则 ID 全部来自能力目录 —— 模型看得到"能填什么"，
  // 看不到也不会瞎猜。之前不给这份清单，模型照着域 id 猜规则名，
  // 猜成 swallowed_exceptions / runaway_functions，两个域直接查不了。
  const ruleIds = (catalog || []).map(c => c.rule).filter(Boolean);
  const llm = makeLlm(trace, mode, mockScript);

  // ===== 阶段 0：拆分任务域 =====
  const s0 = await stage0SplitDomains(trace, { goal, catalog, llm });
  if (!s0.ok) return finish(trace, s0.report, 'failed');

  // ===== 阶段 1/2/3：逐域 规划 → 执行 → 两层校验 =====
  const { domainResults, skipByTarget } = await runAllDomains(trace, {
    domains: s0.domains, tools, catalog, target, llm, ruleIds,
  });

  // ===== 阶段 4：汇总 + 核对 + 缺口 =====
  const s4 = await stage4Summarize(trace, {
    goal, catalog, domains: s0.domains, domainResults, skipByTarget, llm,
  });
  if (!s4.ok) return finish(trace, s4.report, s4.status);

  return finish(trace, s4.report, s4.status, {
    durationMs: Date.now() - t0, domainResults,
  });
}

// LLM 调用这一层的唯一入口。
// 抽出来的理由不只是"函数太长"：mock 和 real 必须共用同一套 trace 写法，
// 不然预演跑出来的链路和真实跑出来的链路长得不一样，
// 而"回放步数 = 实时步数"正是靠两边完全同构才成立的。
function makeLlm(trace, mode, mockScript) {
  if (mode === 'mock') return makeMockLlm(trace, mockScript);

  return async (prompt, purpose, schema) => {
    const r = await askJson(prompt, { timeoutMs: 180_000 });
    trace.llm({
      model: 'deepseek-flash', purpose,
      promptTokens: r.usage?.prompt, completionTokens: r.usage?.completion,
      durationMs: 0, ok: r.ok,
      error: r.ok ? undefined : r.code,
      // 只记 code 会把 harness 好不容易带出来的 stderrTail/detail 丢掉，
      // 回放时就又退化成"NO_FINAL_EVENT，看不出为什么"——那正是这台机器要消灭的东西。
      detail: r.ok ? undefined : [r.detail, r.raw].filter(Boolean).join(' | ').slice(0, 400) || undefined,
    });
    if (!r.ok) return r;
    const v = validateArgs(schema, r.data);
    if (!v.ok) return { ok: false, kind: 'reject', code: v.code, detail: v.detail || JSON.stringify(v.errors) };
    return r;
  };
}

// ===== 阶段 0：拆分任务域 =====
//
// 契约：返回 { ok:true, domains } 或 { ok:false, report }。
// 失败时把整份 report 一起交出去，而不是让调用方自己拼 ——
// "拆域失败"这句话只能有一种写法，写两遍就会有两种口径。
async function stage0SplitDomains(trace, { goal, catalog, llm }) {
  trace.plan('阶段 0：拆分任务域', { stage: 0 });
  const split = await llm(SPLIT_PROMPT(goal, catalog), 'split_domains', DOMAIN_SCHEMA);

  if (!split.ok) {
    trace.error('stage0', `拆域失败：${split.code} ${split.detail || ''}`);
    return {
      ok: false,
      report: {
        verdict: '不能上',
        conclusions: [],
        gaps: [`拆域失败（${split.code}），本次没有任何检查被执行`],
      },
    };
  }

  // 先校验，再记录。
  // 反过来写过一次：先 map(d => d.id) 记日志、后校验 —— 于是 domains:[null] 时
  // 日志那一行先 TypeError，校验器根本轮不到执行。
  // 顺序就是 defence：脏数据必须在校验器那一关被挡，不能在校验器之前先被打死。
  const dv = validateDomains(split.data);

  if (dv.ok) {
    trace.write({ kind: 'decide', text: `拆出 ${split.data.domains.length} 个域`, domains: split.data.domains.map(d => d.id) });
  } else {
    // 拆域不合格不重试 —— 重试只会让模型换个姿势继续拆错。
    // 直接退化成单域全量扫描：宁可覆盖不足，也不让一个坏拆解污染后面所有阶段。
    trace.error('stage0', `拆域不合格（${dv.code}）：${dv.detail}，退化为单域全量`);
    split.data = { domains: [{ id: 'full_scan', question: goal, doneWhen: '全部规则跑完', capability: null, fullScope: true }] };
  }

  // 覆盖度核对：模型漏掉的检查类由代码补齐（原因见 fillMissingCapabilities 注释）。
  if (dv.ok) {
    const fill = fillMissingCapabilities(split.data.domains, catalog);
    if (fill.added.length) {
      trace.write({
        kind: 'decide',
        text: `模型没拆出这 ${fill.added.length} 类检查，已按能力目录补齐：${fill.added.join('、')}`,
        added: fill.added,
      });
    }
  }

  return { ok: true, domains: split.data.domains };
}

// ===== 阶段 1/2/3：逐域跑一遍 =====
//
// 这里只负责遍历和收集。每个域怎么跑在 runOneDomain 里 ——
// 一个域的失败不该让整轮停下来，所以每个域无论成败都要产出一条 domainResult，
// 让阶段 4 的缺口清单能数得清"有几类没查成"。
async function runAllDomains(trace, { domains, tools, catalog, target, llm, ruleIds }) {
  const domainResults = [];

  // 没扫到的文件：按目标去重后进报告。
  //
  // 同一个目标会被好几个域各扫一遍（每个域限定不同规则），而"哪些文件被跳过"
  // 跟规则无关 —— 所以按目标取一次，不能按域累加，否则 5 个域会把 486 说成几千。
  const skipByTarget = new Map();
  const ctx = { tools, catalog, target, llm, ruleIds, skipByTarget };

  for (const domain of domains) {
    domainResults.push(await runOneDomain(trace, ctx, domain));
  }
  return { domainResults, skipByTarget };
}

// 一个域：阶段 1 定策略 → 阶段 2 执行 → 阶段 3 两层校验（含一次重试）。
// 无论走哪条失败分支，都必须 return 一条 domainResult，不许抛、不许静默跳过。
async function runOneDomain(trace, ctx, domain) {
  const { tools, catalog, target, llm, ruleIds, skipByTarget } = ctx;

    trace.plan(`处理域 ${domain.id}`, { stage: 1, domain: domain.id, question: domain.question });

    // --- 阶段 1：定策略 ---
    //
    // 主干固定：能力目录已经写死了"这个域用什么规则查"。
    // 这种情况**不调模型** —— 参数里唯一要填的只有 path 和 only，
    // 而 path 由编排注入、only 由能力目录写死，模型没有任何决策空间，
    // 调它只会引入错误（实测：把 snake_case 的目录 id 原样塞进 only，
    // 撞上 kebab-case 的真实规则名，两个域直接 RULE_NOT_FOUND）。
    //
    // 什么时候还让模型出场：
    //   · 域需要编排给不了的参数（impact_of_change 要知道改哪几行）
    //   · 域是模型自己拆出来的、目录里没有的（capability 不在目录内）
    // 这符合"主干稳定，分支灵活"：主干上不给模型犯错的机会，分支上才让它判断。
    const fixedRule = rulesForCapability(catalog, domain.capability);
    const fixedTool = toolForCapability(catalog, domain.capability);
    const isFullScan = domain.id === 'full_scan' || domain.fullScope === true;

    let planData = null;

    if (fixedRule || isFullScan) {
      planData = {
        tool: 'scan_rules',
        args: fixedRule ? { only: fixedRule } : {},
        why: fixedRule
          ? `能力目录固定映射：${domain.capability} → ${fixedRule.join(',')}`
          : '全量域：不限定规则，全部跑',
      };
      trace.decide(`域 ${domain.id} 的检查策略由能力目录固定，未调模型`, {
        domain: domain.id, capability: domain.capability || null, args: planData.args,
      });
    } else {
      const plan = await llm(PLAN_PROMPT(domain, tools, ruleIds), `plan:${domain.id}`, {
        type: 'object',
        properties: {
          tool: { type: 'string' },
          args: { type: 'object' },
          why: { type: 'string' },
          giveUp: { type: 'string' },
        },
      });

      if (!plan.ok) {
        trace.error(`stage1:${domain.id}`, `规划失败：${plan.code} ${plan.detail || ''}`);
        return { id: domain.id, question: domain.question, status: 'failed', reason: `规划失败：${plan.code}` };
      }
      if (plan.data.giveUp) {
        trace.decide(`域 ${domain.id} 放弃：${plan.data.giveUp}`);
        return { id: domain.id, question: domain.question, status: 'failed', reason: plan.data.giveUp };
      }
      planData = plan.data;

      // 目录指定了工具（例如 change_impact → impact_of_change），
      // 但参数要模型填：这里只锁工具，不锁参数。
      if (fixedTool && planData.tool !== fixedTool) {
        trace.decide(`域 ${domain.id} 的工具由能力目录锁定：${planData.tool} → ${fixedTool}`, { domain: domain.id });
        planData = { ...planData, tool: fixedTool };
      }
    }

    const tool = tools.find(t => t.id === planData.tool);
    if (!tool) {
      // 模型选了一个不存在的工具 —— 这是规划跑偏，直接判，不许它自己修正
      trace.error(`stage1:${domain.id}`, `模型选了不存在的工具：${planData.tool}`);
      return { id: domain.id, question: domain.question, status: 'failed', reason: `工具不存在：${planData.tool}` };
    }

    // 路径这件事要按工具语义分两种，不能一刀切。细节见 resolveToolPath 的注释。
    const pr = resolveToolPath(tool, planData.args || {}, target);
    if (pr.note) trace.decide(`域 ${domain.id} ${pr.note}`, { domain: domain.id });
    if (!pr.ok) {
      // skipped 和 failed 必须分开报：一个不是问题，一个是问题。
      // 用 error 事件写 skipped 会让归因表把它算成故障（"工具坏了/参数错了"），
      // 于是人跑去修一个没坏的东西。
      if (pr.skipped) {
        trace.decide(`域 ${domain.id} 跳过：${pr.reason}`, { domain: domain.id, skipped: true });
        return { id: domain.id, question: domain.question, status: 'skipped', reason: pr.reason };
      }
      trace.error(`stage1:${domain.id}`, pr.reason);
      return { id: domain.id, question: domain.question, status: 'failed', reason: pr.reason };
    }
    let args = pr.args;

    // 主干固定：全量域不许被模型缩范围。
    // 实测踩到过一次：拆域不合格退化到 full_scan 之后，模型给的参数是
    // only:["silent-catch"] —— 一个本该"全查"的域被悄悄缩成一条规则，
    // 而后面所有结论都建立在"其余没问题"这个假设上。
    // 这不是参数错，是规划跑偏，必须在执行前拦。
    if ((domain.id === 'full_scan' || domain.fullScope) && Array.isArray(args.only)) {
      trace.decide(`域 ${domain.id} 是全量域，剔除模型给的 only:${args.only.join(',')}`);
      const { only, ...rest } = args;
      args = rest;
    }

    trace.decide(`域 ${domain.id} → ${tool.id}`, { why: planData.why, args });

    // --- 阶段 2：执行 + 阶段 3 两层校验（含一次重试）---
    return await executeWithGuards(trace, { tool, args, domain, skipByTarget });
}

// 阶段 2 + 阶段 3：执行一次工具，前后各过一道校验，坏结果重试一次。
//
// 单独成函数的理由：这 80 行是"错误不往下走"这条主张的唯一执行点，
// 它埋在一个 400 行的流程里时，读代码的人永远看不到它 ——
// 而它是整个仓库最该被看见的一段。
//
// 三条硬规矩，改动这里之前先读完：
//   · 入参不合格不许执行（参数错重试无意义，直接兜底）
//   · 工具抛异常要连 code 一起接住（否则"参数错"和"工具坏"分不开）
//   · 出参不合格不许交给下游（可以重试一次，再不行就判这个域失败）
async function executeWithGuards(trace, { tool, args, domain, skipByTarget }) {
    let attempt = 0;
    while (attempt < 2) {
      attempt += 1;
      trace.toolArgs(tool.id, args);

      const inV = validateArgs(tool.schema, args);
      trace.guardIn(tool.id, inV);
      if (!inV.ok) {
        const action = decideAfterGuard(inV);
        trace.decide(`入参校验不过（${inV.code}）→ ${action}`, { attempt });
        if (action === 'retry_once' && attempt < 2) continue;
        // 带上具体是哪个字段错了。
        // 只写 code 的话，人看到"入参不合法：TOO_SHORT"还得自己猜是 path 还是 only ——
        // 而这台机器的全部意义就是"不用猜"。
        const why = (inV.errors || []).map(x => x.detail).filter(Boolean).join('；')
          || inV.detail || inV.code;
        return { id: domain.id, question: domain.question, status: 'failed', reason: `入参不合法：${why}` };
      }

      const started = Date.now();
      let result;
      try {
        result = await tool.run(args);
      } catch (e) {
        // 连 code 一起接住。只留 message 的话，"参数错"和"工具坏"在下游分不开 ——
        // 实测：把目录当成文件传，抛的是 EISDIR，但 code 丢了，
        // 于是归成 TOOL_ERROR，报告写"工具执行报错"。修错方向比不修更贵。
        result = { error: e.message, code: e.code };
      }
      const dur = Date.now() - started;
      trace.toolResult(tool.id, true, result, { durationMs: dur });

      const outV = validateResult(tool.id, result, tool.resultSpec || {});
      trace.guardOut(tool.id, outV);

      if (outV.ok) {
        // 跳过的文件不参与"结论"，但必须出现在报告里 —— 见阶段 4 gaps 的用法。
        if (result && result.meta && typeof result.meta.skippedFiles === 'number') {
          const key = String(args.path || '');
          const prev = skipByTarget.get(key);
          if (!prev || result.meta.skippedFiles > prev.count) {
            skipByTarget.set(key, {
              count: result.meta.skippedFiles,
              byReason: result.meta.skippedByReason || {},
            });
          }
        }
        // clean 是「查过了、没有」，不是「没查到」。
        // 之前这里一律写成 ok，而空结果在上一层就被判 empty 干掉了 ——
        // 后果是：一个干净文件跑体检，四个域全被拦，最后判"不能上"。
        // 干净代码判不能上，比漏报还坏，因为它会让这个工具直接被弃用。
        return {
          id: domain.id, question: domain.question,
          status: outV.clean ? 'clean' : 'ok',
          evidence: outV.clean ? '已查，未发现此类问题（0 条是结论，不是缺数据）'
            : (result.data !== undefined ? result.data : result),
          tool: tool.id, durationMs: dur,
        };
      }

      const action = decideAfterGuard(outV);
      trace.decide(`出参不可信（${outV.kind}/${outV.code}）→ ${action}`, { attempt, detail: outV.detail });
      if (action === 'retry_once' && attempt < 2) continue;

      return {
        id: domain.id, question: domain.question, status: 'failed',
        reason: `${outV.kind}:${outV.code} ${outV.detail}`,
      };
    }

    // 理论上到不了这里（两条路各自都 return 或 continue 到 attempt 用尽）。
    // 但"理论上到不了"正是最容易长出静默分支的地方 —— 显式返回一条 failed，
    // 让它出现在缺口清单里，比让这个域凭空消失强。
    return {
      id: domain.id, question: domain.question, status: 'failed',
      reason: '两层校验都没给出结论（重试次数用尽，且没有任何分支认领这次失败）',
    };
}

// ===== 阶段 4：汇总 + 核对 + 缺口 =====
//
// 契约：返回 { ok:true, report, status } 或 { ok:false, report, status }。
// ok 只表示"有没有一份能交出去的 report"，最终判定在 report.verdict 里 ——
// 把这两件事混在一个布尔里，就会出现"判定是不能上、但函数返回成功"这种读不懂的状态。
async function stage4Summarize(trace, { goal, catalog, domains, domainResults, skipByTarget, llm }) {
  trace.plan('阶段 4：汇总解释', { stage: 4 });
  const usable = domainResults.filter(d => d.status === 'ok' || d.status === 'clean');
  if (usable.length === 0) {
    // 一个域都没查成，不让模型总结 —— 它只能编
    trace.error('stage4', '没有任何域产出可信结果，跳过模型汇总');
    return {
      ok: false,
      status: 'no_evidence',
      report: {
        verdict: '不能上',
        conclusions: [],
        gaps: domainResults.map(d => `${d.id}: ${d.reason}`),
      },
    };
  }

  const sum = await llm(SUMMARIZE_PROMPT(goal, domainResults), 'summarize', {
    type: 'object',
    properties: {
      verdict: { type: 'string', enum: ['能上', '有条件上', '不能上'] },
      conclusions: { type: 'array', items: { type: 'object', properties: { domain: { type: 'string' }, text: { type: 'string' } }, required: ['domain', 'text'] } },
      gaps: { type: 'array', items: { type: 'string' } },
    },
    required: ['verdict', 'conclusions', 'gaps'],
  });

  if (!sum.ok) {
    trace.error('stage4', `汇总失败：${sum.code}`);
    // 汇总失败不等于检查失败 —— 用确定性的兜底报告，把可信结果原样交出去。
    // 注意这里也要认 clean：全部域都"查过了、没问题"时，兜底判定必须是能上，
    // 否则模型一挂，干净代码又变成不能上。
    const allClean = usable.length > 0 && usable.length === domainResults.length
      && usable.every(d => d.status === 'clean');
    return {
      ok: false,
      status: 'summarize_failed',
      report: {
        verdict: allClean ? '能上' : usable.length ? '有条件上' : '不能上',
        conclusions: usable.map(d => ({
          domain: d.id,
          text: d.status === 'clean'
            ? `${d.question}：已检查，未发现此类问题`
            : `${d.question}：原始证据 ${evidenceDigest(d.evidence)}`,
        })),
        gaps: [
          ...domainResults.filter(d => d.status !== 'ok' && d.status !== 'clean').map(d => `${d.id}: ${d.reason}`),
          '汇总模型调用失败，以上为原始证据',
        ],
      },
    };
  }

  // ===== 阶段 4 的第二层：校验模型的汇总输出 =====
  return await stage4Reconcile(trace, {
    catalog, domains, domainResults, skipByTarget, usable, rec: reconcileSummary(sum.data, domainResults),
  });
}

// ===== 阶段 4 的第二层：校验模型的汇总输出 =====
//
// 这里不调模型，只做核对。三件事：
//   编造的域 → 丢；判定与证据不符 → 以证据为准；全丢光 → 兜底。
// 不做这一层，前面那些防护就都白费了 —— 因为最终给人看的就是这几行字。
//
// 它和上面的 stage4Summarize 分成两个函数，是因为"模型说了什么"和
// "证据允许它说什么"本来就是两件事。混在一起写过一版，
// 结果是判定被模型那句话偷偷改掉，而报告上完全看不出来 ——
// 那正是这个仓库存在的理由（假阴性比漏报危险），所以结构上就不许再混。
async function stage4Reconcile(trace, { catalog, domains, domainResults, skipByTarget, usable, rec }) {
  if (rec.corrected) {
    trace.write({
      kind: 'decide',
      text: `汇总判定与证据不符：模型说「${rec.modelVerdict || '空'}」，证据只支持「${rec.verdict}」（${rec.why}）→ 以证据为准`,
    });
  }
  for (const d of rec.dropped) {
    trace.error('stage4', `丢弃一条结论：${d.why}（domain=${d.domain}）`, { dropped: d });
  }

  const gaps = [...rec.gaps];

  // 没扫的文件写进报告。
  //
  // 自查时发现的：486 个文件按"构建产物"被跳过，报告上完全没有这件事。
  // 跳过是对的（压缩产物上的判断没有意义），但它必须可见 ——
  // 否则读的人会以为"全部扫过了，就只有这几条"，把"没查"当成"没问题"。
  const skipTotal = [...skipByTarget.values()].reduce((n, x) => n + x.count, 0);
  if (skipTotal > 0) {
    const reasons = [];
    for (const v of skipByTarget.values()) {
      for (const [k, c] of Object.entries(v.byReason)) reasons.push(`${k}（${c} 个）`);
    }
    gaps.push(`另有 ${skipTotal} 个文件没扫：${reasons.join('；')}。这些文件不在上面的结论范围内`);
  }
  if (rec.corrected) gaps.push(`模型原本判定「${rec.modelVerdict || '空'}」，与证据不符，已按证据改为「${rec.verdict}」`);
  if (rec.dropped.length) gaps.push(`有 ${rec.dropped.length} 条结论因指向本次没跑过的域被丢弃`);

  // 自动补的域要写在报告里。不写的话，用户会以为"模型想到要查这些"，
  // 下次换个目标它又漏了，用户也不知道该盯着哪一类。
  const autoAdded = (domains || []).filter(d => d && d.autoAdded).map(d => d.id);
  if (autoAdded.length) gaps.push(`这几类检查模型没有自己拆出来，是按能力目录补做的：${autoAdded.join('、')}`);

  // 不适用要说，但必须说清"这不是缺口"，否则读的人会去补一件不必补的事。
  const skippedDoms = domainResults.filter(d => d.status === 'skipped');
  for (const d of skippedDoms) {
    gaps.push(`当前场景不适用（不是缺口，不用补）：${d.id} —— ${d.reason}`);
  }

  // 引擎里有、但这次没有任何域去查的规则，必须写进报告。
  //
  // 这是本次最值钱的一条：实测拿一个 H5 项目跑，引擎查出 4 条 high
  // （`video.play().catch(() => {})`，会让画面卡在第一帧、BGM 不响），
  // 而能力目录里没有对应项，五个域全报"未发现"，最后判定"能上"。
  //
  // 它不报错、不崩溃，结论干净得像真的查过 —— 这是假阴性，不是覆盖不足。
  // 差别在于：覆盖不足会让人谨慎，假阴性会让人放心上线。
  // 所以这条由代码算、由代码写，不经模型，也不接受模型省略。
  let uncovered = [];
  try {
    uncovered = await uncoveredRules();
  } catch (e) {
    trace.error('stage4', `覆盖检查失败：${e.message}`);
    gaps.push('没能确认是否存在"有规则但没被检查"的情况（覆盖检查本身出错了）');
  }
  if (uncovered.length) {
    trace.decide(`有 ${uncovered.length} 条规则这次没被任何域覆盖：${uncovered.join(', ')}`, { uncovered });
    gaps.push(`这几条规则这次完全没跑：${uncovered.join('、')}。**它们的问题不会出现在上面的结论里，不要当成"没问题"**`);
  }
  if (rec.unmentioned.length) gaps.push(`这些域跑过但模型没单独解释，已附原始证据：${rec.unmentioned.join('、')}`);
  // 部分漏说也要点名。埋雷样本实测：一个域 4 条证据只说了 1 条，
  // 报告上"域有结论、状态 ok"，看不出少了 3 条 —— 那 3 条等于没查。
  for (const p of rec.partial || []) {
    gaps.push(`${p.domain} 共 ${p.total} 处，模型只单独解释了其中 ${p.total - p.missed} 处，其余 ${p.missed} 处已按证据补上`);
  }

  // 对账单：能力目录 → 域 → 证据 → 结论 逐行核一遍。
  //
  // 上面那些 gaps 是"我知道要检查什么"才写的，这张表是"不管我想没想到"都要核。
  // 每一行答不出"查了吗 / 谁查的 / 查到几条 / 说了几条"，就在这里现形。
  // 写在 trace 里，回放时能看到当次的完整对账结果 —— 不用再靠人回忆当时查了啥。
  const ledger = buildCoverageLedger(catalog, domains, domainResults, rec.conclusions, rec.filledLines);
  trace.write({
    kind: 'decide',
    text: ledger.complete
      ? `对账通过：${ledger.rows.length} 类检查全部查清并解释`
      : `对账有 ${ledger.broken} 类没查干净（未覆盖 ${ledger.uncovered} / 未解释 ${ledger.unexplained}）`,
    ledger: ledger.rows.map(r => ({
      cap: r.capability, dom: r.domain, auto: r.autoAdded,
      status: r.status, ev: r.evidenceCount, said: r.mentioned, gaps: r.gaps.length,
    })),
  });
  // 对账单指出的问题必须进报告，否则这张表只有我自己看得见。
  // 但和上面已有的说法去重：同一个问题说两遍，人会以为出了两个问题。
  for (const g of ledgerGaps(ledger)) {
    if (!gaps.some(x => x.includes(g) || g.includes(x))) gaps.push(g);
  }

  // 结论被清空 = 这份报告没有可解释的内容，不许拿空壳冒充结论
  if (rec.conclusions.length === 0) {
    trace.error('stage4', '汇总输出没有一条可溯源的结论，改用确定性兜底');
    return {
      ok: false,
      status: 'summarize_unreconciled',
      report: {
        verdict: rec.verdict,
        conclusions: usable.map(d => ({
          domain: d.id,
          text: d.status === 'clean'
            ? `${d.question}：已检查，未发现此类问题`
            : `${d.question}：原始证据 ${evidenceDigest(d.evidence)}`,
        })),
        gaps: [...gaps, '汇总输出无可溯源结论，以下为原始证据直接生成'],
      },
    };
  }

  return { ok: true, status: 'ok', report: { verdict: rec.verdict, conclusions: rec.conclusions, gaps } };
}

function finish(trace, report, status, extra = {}) {
  trace.final(JSON.stringify(report), { status, ...extra });
  return { report, status, traceFile: trace.file, runDir: trace.runDir, usage: trace.usage };
}

// mock：没有 API key 时也能跑通全链路。
// 它不是"假的测试" —— 它走的是同一套 trace、同一套校验、同一套编排，
// 只是把"模型说什么"变成了预置答案。换真 key 时，唯一变化的是 llm() 的实现。
function makeMockLlm(trace, script) {
  const cur = {};
  return async (prompt, purpose) => {
    const key = purpose.split(':')[0];
    cur[key] = (cur[key] || 0);
    const queue = (script && script[key]) || [];
    const pick = queue[Math.min(cur[key], queue.length - 1)];
    cur[key] += 1;
    const tokens = { prompt: Math.round(prompt.length / 3), completion: 80 };
    trace.llm({ model: 'mock', purpose, promptTokens: tokens.prompt, completionTokens: tokens.completion, durationMs: 5, ok: !pick?.error });
    if (!pick) return { ok: false, kind: 'malformed', code: 'MOCK_EXHAUSTED' };
    if (pick.error) return { ok: false, kind: 'malformed', code: pick.error };
    return { ok: true, data: pick, usage: tokens, raw: JSON.stringify(pick) };
  };
}
