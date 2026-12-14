// 修复方案生成：把可信 findings 交给 harness，换回一份"下游 agent 能直接开工"的改法卡。
//
// ── 为什么单独一个模块，不塞进五阶段 ──────────────────────────────
//
// 五阶段的主干是固定的：拆域 / 规划 / 执行 / 校验 / 汇总，模型只在少数几步说话，
// "查什么"由代码定。生成改法是另一件事 —— 它需要模型读上下文、写出具体 diff，
// 不能混进那条链路里，否则模型一旦参与决策"查什么"，主干固定就没了。
// 所以这里是**链路之后的一步**：拿已经对账过的 findings，做交付物转换。
//
// ── 为什么不用离线模板拼改法 ──────────────────────────────────────
//
// 离线能确定的是"定位 / 原文 / 问题 / 修复方向 / 验证命令"，这些工具拼死；
// 但"具体替换成什么"必须看上下文 —— 同一个 `isSale7.test(...)`，
// 是改成正则还是改成布尔比较，取决于它在业务里表示什么。
// 这套工具的消费者本来就是 agent（harness 底层），所以交给模型是合理的；
// 关键是模型不许碰确定的部分，也不许瞎编引用 —— 下面每一条都校验。

import fs from 'node:fs';
import path from 'node:path';
import { askJson } from './dsh-driver.mjs';

// 生成的方案版本。回包格式改了要升版本，否则下游不知道按哪版读。
// v2（2026-12-14）：加 autoApply / requiresHuman / gateReason / sideEffects，
// 并把 applyHint 从每条挪到 plan 顶层。旧版下游读到的是"每条都带一句中文提示"，
// 而中文提示不是接口 —— agent 要么读不懂，要么跳过。
export const FIX_PLAN_VERSION = 2;

// ── 准入判据：下游 agent 按不按这条改，必须能用布尔判断 ─────────────
//
// 为什么单独抽出来、为什么判据只认 confidence 和 after：
//
// 上一版每条只有 confidence（high/medium/low）和一段中文 note。
// 那是**给模型自评用的**，不是给下游下指令用的 —— 一个 agent 拿到
// `confidence: "medium"` 没有任何可执行的依据：medium 是"能改但要小心"
// 还是"别碰"？只能去读 note 里那句"具体模式需业务确认"，而它读不懂中文也会跳过。
//
// 后果不是纸面上的。实测样本 fixtures/known-bugs.mjs:172：
//   const isSale7 = true;
//   if (isSale7.test(row.name)) return 1;   ← 布尔没有 .test，必崩
//   return 0;
// 模型给的改法是 `if (isSale7) return 1;`（confidence=medium），
// 崩是不崩了，但 `return 0` 从此不可达，**所有货一律 return 1**。
// 测试全绿、代码能跑、货号过滤永久消失 —— 一个 agent 在真实项目里
// 照这条改完，不会有人发现。
//
// 所以：凡是"改完不崩但语义可能不对"的，一律不许自动应用。
// 判据只看两个机器可判的字段，不解析 note：
export function gateOf(item) {
  const hasAfter = typeof item?.after === 'string' && item.after.trim().length > 0;
  const conf = String(item?.confidence || '');
  if (conf === 'high' && hasAfter) {
    return { autoApply: true, requiresHuman: false, gateReason: '' };
  }
  if (!hasAfter) {
    return { autoApply: false, requiresHuman: true, gateReason: 'no_fix_given' };
  }
  if (conf === 'medium') {
    return { autoApply: false, requiresHuman: true, gateReason: 'needs_business_context' };
  }
  // 到这里只可能是 low 且给了 after（校验没禁止这种组合）。
  // 模型自己说"不确定"却给了改法，那更不能自动应用。
  return { autoApply: false, requiresHuman: true, gateReason: 'low_confidence' };
}


// 这套工具支持的严重度。模型若给出别的值，判回包不可信。
const SEV = new Set(['critical', 'high', 'medium', 'low']);

// ── 输入的干净化 ──────────────────────────────────────────────────
//
// 只有"能指回原始 finding"的条目才配交给模型。
// 凭空造一条 finding 让模型改，它只能编 —— 编出来的改法看着很像真的，
// 而下游 agent 拿到就会去改一个不存在的问题。这一层是防那种事。
export function cleanFindings(findings) {
  if (!Array.isArray(findings)) return [];
  const seen = new Set();
  const out = [];
  for (const f of findings) {
    if (!f || typeof f !== 'object') continue;
    const rule = String(f.rule || '').trim();
    const file = String(f.file || '').trim();
    const evidence = String(f.evidence || '').trim();
    const line = Number(f.line);
    if (!rule || !file || !evidence || !Number.isInteger(line) || line < 1) continue;
    if (!SEV.has(f.severity)) continue;
    // 同一个位置同一条规则去重：duplicate 只会浪费 token，
    // 而且模型可能给同一处两个互相矛盾的改法。
    const key = `${rule}|${file}|${line}|${evidence}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      rule,
      severity: f.severity,
      file,
      line,
      evidence,
      message: String(f.message || ''),
      why: String(f.why || ''),
      // fix 是"方向"，不是改法 —— 交给模型当约束，不当答案。
      fixHint: String(f.fix || ''),
    });
  }
  return out;
}

// 验证命令由工具给死，不让模型填。
// 模型填的命令可能指向不存在的脚本，或者干脆是 `echo ok` —— 那等于没有验收。
// 这里只给两类真实存在的：语法检查（所有 js/mjs 都能跑）和项目自带的测试（有才给）。
//
// 前提：这些命令要在**被改项目的根目录**跑（不是工具自己的目录，也不是随便一个 cwd）。
// 下游 agent 拿到方案时若在一个复制出来的隔离目录里改，项目测试那条可能不存在 ——
// 那时它该自己判断"这个项目有没有测试"，而不是把方案里的命令当万能药。
function verifyCommands(target) {
  const cmds = [];
  // 路径用相对形式：下游 agent 的工作目录未必和生成时相同，写死绝对路径
  // 会让命令在它的机器上指向一个不存在的盘符/用户目录。
  // 取不到相对路径（跨盘等边界）才退回绝对路径。
  let display = String(target);
  try {
    const rel = path.relative(process.cwd(), target);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) display = rel;
  } catch { /* 跨盘无法取相对路径，保留原值 */ }
  // node --check 是零依赖的，且对 mjs/cjs/js 都成立。
  // 路径带空格时用引号包起来，避免下游 shell 切断。
  cmds.push(`node --check "${display}"`);
  try {
    const pkg = path.join(target.endsWith(path.sep) ? target : path.dirname(target), 'package.json');
    let p = pkg;
    // 往上找两层就够了：太远会把别的项目 package.json 当自己的。
    for (let i = 0; i < 2 && !fs.existsSync(p); i++) p = path.join(path.dirname(path.dirname(p)), 'package.json');
    if (fs.existsSync(p)) {
      const j = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (j.scripts && (j.scripts.selftest || j.scripts.test)) {
        const st = path.join(path.dirname(p), 'bin', 'selftest.mjs');
        let stDisplay = st;
        try {
          const rel = path.relative(process.cwd(), st);
          if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) stDisplay = rel;
        } catch { /* 保留绝对路径 */ }
        cmds.push(`node ${stDisplay}`);
      }
    }
  } catch { /* 读不到 package.json 就不给这条路，不猜 */ }
  return cmds;
}

// ── task 拼装 ─────────────────────────────────────────────────────
//
// 结构固定：先讲清身份和边界，再列不可协商的约束，最后附证据。
// 不写"请尽量""最好"这类软话 —— 模型对软话的理解不稳定，
// 用 MUST / 不许 这类硬约束，回包校验才好落地。
export function buildFixPlanTask(findings, target, meta = {}) {
  const items = findings.map((f, i) => {
    return [
      `[${i + 1}] ${f.severity} / ${f.rule}`,
      `  文件：${f.file}`,
      `  行号：${f.line}`,
      `  原文：${f.evidence}`,
      `  问题：${f.message}`,
      `  为什么危险：${f.why}`,
      `  修复方向（仅作参考，不是答案）：${f.fixHint || '（无）'}`,
    ].join('\n');
  }).join('\n\n');

  const verify = verifyCommands(target);
  return [
    '你是代码修复方案生成器。下面是一份静态体检的可信问题清单，你的任务是给出每一条的**具体改法**，让下游 agent 拿着能直接改。',
    '',
    '硬约束（违反任何一条，整份输出作废）：',
    '1. 只处理下面列出的问题，不许新增问题、不许合并问题、不许改顺序。',
    '2. 每个 item 的 index 必须与输入的序号一一对应，file / line / evidence 必须原样照抄，不许改写、不许"美化"。',
    '3. before 字段必须与输入的 evidence **完全一致**（含空格和标点）。对不上视为瞎编。',
    '4. after 字段必须是能直接替换 before 的完整代码文本，不是描述、不是伪代码、不是"改成 XXX 即可"。',
    '5. 不许重写整个文件、不许"顺手优化"其它地方、不许改函数签名或对外 API。',
    '6. 如果某条你判断无法给出确定的改法（例如需要业务上下文），confidence 填 low，并在 note 里说明缺什么；不许硬编一个 after。',
    '7. 只输出 JSON，不要 Markdown 代码块，不要解释性文字。',
    '8. 如果这个改法会让别处的代码变得不可达、失去原来的作用、或者依赖某个业务前提，',
    '   必须写进 sideEffects。举一个真实例子：把 `if (x.test(y)) return 1;` 改成 `if (x) return 1;`',
    '   虽然不再崩，但 x 是常量 true 时，下面的 `return 0` 从此不可达，所有输入都返回 1。',
    '   这种情况要把 confidence 填 medium 或 low，并在 sideEffects 里写清"哪个分支会死"。',
    '   宁可不给改法（after 留空、confidence=low），也不要给一个能跑但语义错的改法。',
    '',
    '输出 schema（必须严格遵循）：',
    '{',
    '  "version": 2,',
    '  "items": [',
    '    {',
    '      "index": 1,',
    '      "file": "原样照抄",',
    '      "line": 原样照抄的数字,',
    '      "evidence": "原样照抄",',
    '      "before": "与 evidence 完全一致",',
    '      "after": "可直接替换的完整代码文本；无法给出时用空字符串",',
    '      "confidence": "high | medium | low",',
    '      "sideEffects": "这个改法会改变什么行为 / 让哪条路变得不可达；没有就空字符串",',
    '      "note": "补充说明；没有就空字符串"',
    '    }',
    '  ]',
    '}',
    '',
    `验证命令（由工具给定，你只需原样带入每条的 verify 字段，不许改）：${JSON.stringify(verify)}`,
    '',
    `体检目标：${target}`,
    meta.verdict ? `体检判定：${meta.verdict}` : '',
    '',
    '问题清单：',
    items,
  ].filter(Boolean).join('\n');
}

// ── 回包校验 ─────────────────────────────────────────────────────
//
// 这里是整套东西的命门：模型再聪明，吐错格式或对不上原文都必须被打回。
// 校验分两层：结构（schema 对不对）和**锚点**（before 是否真等于原文）。
// 第二层尤其重要 —— 只查结构的话，模型可以把 file/line 填成它编的，
// 下游 agent 就会去改一个不存在的位置。
export function validateFixPlan(data, findings) {
  if (!data || typeof data !== 'object') {
    return { ok: false, code: 'NOT_OBJECT', detail: '回包不是对象' };
  }
  if (data.version !== FIX_PLAN_VERSION) {
    return { ok: false, code: 'VERSION_MISMATCH', detail: `回包版本 ${data.version}，期望 ${FIX_PLAN_VERSION}` };
  }
  if (!Array.isArray(data.items)) {
    return { ok: false, code: 'NO_ITEMS', detail: '回包没有 items 数组' };
  }
  if (data.items.length !== findings.length) {
    return {
      ok: false, code: 'ITEM_COUNT',
      detail: `回包 ${data.items.length} 条，输入 ${findings.length} 条 —— 模型漏项或多项`,
    };
  }

  const errors = [];
  const accepted = [];
  for (let i = 0; i < findings.length; i++) {
    const src = findings[i];
    const got = data.items[i];
    const at = `items[${i}]`;
    if (!got || typeof got !== 'object') { errors.push(`${at} 不是对象`); continue; }

    // 锚点三件套必须原样对上。这是防瞎编的核心。
    if (got.file !== src.file) errors.push(`${at}.file 对不上：${JSON.stringify(got.file)} != ${JSON.stringify(src.file)}`);
    if (Number(got.line) !== src.line) errors.push(`${at}.line 对不上：${got.line} != ${src.line}`);
    if (typeof got.evidence !== 'string' || got.evidence.trim() !== src.evidence) {
      errors.push(`${at}.evidence 对不上原文`);
    }
    // before 用 trim 后比较，和 evidence 校验、引擎口径对齐。
    // 引擎给的 evidence 本身去掉了前导缩进；文件里的真实行是带缩进的。
    // 曾在这里用严格相等，结果模型正确照抄了 evidence 却被打回 ——
    // 校验器比引擎还严，把对的改法判成瞎编。这种"过度校验"和漏校验一样有害。
    if (typeof got.before !== 'string' || got.before.trim() !== src.evidence.trim()) {
      errors.push(`${at}.before 与 evidence 不一致（可能改写或瞎编）`);
    }

    // index 必须等于位置。不按顺序就说明模型重排了，后面的对应关系全乱。
    if (Number(got.index) !== i + 1) errors.push(`${at}.index 应为 ${i + 1}，实际 ${got.index}`);

    if (!['high', 'medium', 'low'].includes(got.confidence)) {
      errors.push(`${at}.confidence 非法：${JSON.stringify(got.confidence)}`);
    }
    if (typeof got.note !== 'string') errors.push(`${at}.note 必须是字符串`);

    // after 为空只允许 confidence=low（明确说无法给出改法）。
    // 不能一边说 high 一边不给改法 —— 那是假交付。
    const after = typeof got.after === 'string' ? got.after : '';
    if (!after.trim() && got.confidence !== 'low') {
      errors.push(`${at}.after 为空但 confidence=${got.confidence}（只有 low 允许不给改法）`);
    }
    // after 不能等于 before —— 那等于什么都没改，却让下游以为改过了。
    if (after.trim() && after.trim() === src.evidence) {
      errors.push(`${at}.after 与原文相同（没有实际改动）`);
    }

    if (!errors.some(e => e.startsWith(at))) {
      const gate = gateOf({ after, confidence: got.confidence });
      accepted.push({
        index: got.index,
        file: got.file,
        line: got.line,
        evidence: got.evidence,
        before: got.before,
        after,
        confidence: got.confidence,
        // 下游 agent 只看这三个字段决定改不改。note 是给人看的，不参与判断。
        autoApply: gate.autoApply,
        requiresHuman: gate.requiresHuman,
        gateReason: gate.gateReason,
        // 模型自报的连带影响（可选）。填了就必须是字符串，不许是"无"这种占位。
        sideEffects: typeof got.sideEffects === 'string' ? got.sideEffects : '',
        note: got.note || '',
        rule: src.rule,
        severity: src.severity,
        message: src.message,
        why: src.why,
        // 验证命令工具给死，不信模型填的
        verify: verifyCommands(src.file),
      });
    }
  }

  if (errors.length) {
    return { ok: false, code: 'ANCHOR_OR_SCHEMA', detail: errors.slice(0, 12).join('；'), errors };
  }
  return { ok: true, items: accepted };
}

// ── 主入口 ───────────────────────────────────────────────────────
//
// 复用 askJson：它已经处理了 harness 串行锁、HARNESS_BUSY 重试、
// NO_FINAL_EVENT 归因、空文本/坏 JSON 出参校验。不在这里重复造。
export async function generateFixPlan({ findings, target, meta = {}, outFile, opts = {} }) {
  const clean = cleanFindings(findings);
  if (!clean.length) {
    return { ok: false, code: 'NO_FINDINGS', detail: '没有可生成方案的可信问题' };
  }

  const task = buildFixPlanTask(clean, target, meta);
  // askJson 的两轮重试专门用于 BAD_JSON / EMPTY_TEXT；失败原因已经带全归因。
  const r = await askJson(task, opts);
  if (!r.ok) {
    return {
      ok: false,
      code: 'LLM_FAILED',
      detail: r.detail || `${r.kind || 'unknown'}/${r.code || 'UNKNOWN'}`,
      usage: r.usage,
    };
  }

  const v = validateFixPlan(r.data, clean);
  if (!v.ok) {
    return { ok: false, code: v.code, detail: v.detail, errors: v.errors, usage: r.usage, raw: r.raw };
  }

  const autoApplyCount = v.items.filter(x => x.autoApply).length;
  const plan = {
    version: FIX_PLAN_VERSION,
    generatedAt: new Date().toISOString(),
    target,
    verdict: meta.verdict || '',
    // 诚实交代：有条目模型明说了给不出改法（gateReason=no_fix_given），
    // 或者给得出但需要业务确认（needs_business_context）。
    // 这两个数字让下游一眼看到"有几条根本不许自动改"。
    unresolved: v.items.filter(x => !x.after.trim()).length,
    requiresHuman: v.items.filter(x => x.requiresHuman).length,
    autoApply: autoApplyCount,
    // ── 套用约定：一份，不是每条重复一遍 ─────────────────────────
    //
    // 上一版这段中文塞在每个 item 的 applyHint 里，14 份一样的长句。
    // 那句话本身是对的（缩进、cwd 都是真坑），但**放在 item 里是错的**：
    // 它是全局约定，agent 要读 14 遍中文才知道怎么定位。
    // 挪到顶层，并且拆成机器可读的字段 + 一句命令式的说明。
    applyContract: {
      // 行号从 1 开始，指**未修改前**的原文件。多条按 line 从大到小应用，
      // 否则改完第一条之后后面的行号全部偏移。
      lineBase: 1,
      lineRefersTo: 'original',
      applyOrder: 'desc',
      // evidence/before 是引擎去掉前导缩进的口径；文件真实行带缩进。
      // 按 before 逐字匹配会找不到 —— 这是实测踩过的坑，不是预防。
      anchorMatch: 'trimmed',
      restoreIndent: true,
      // verify 命令里的相对路径以这个目录为基准。上一版只写在中文提示里，
      // agent 换个 cwd 跑，失败长得像"改错了"。
      verifyCwd: 'targetProjectRoot',
      // 只应用 autoApply=true 的条目。requiresHuman=true 的一律不动，
      // 哪怕它带着 after —— 那正是"改完不崩但语义可能不对"的那一类。
      applyOnlyWhen: 'autoApply === true',
    },
    applyHint: '按 line 从大到小应用 autoApply=true 的条目；before 用 trim 后比较（原文可能有缩进），'
      + '替换时给 after 每行补回原行的缩进；verify 命令在被改项目根目录下执行。',
    items: v.items,
  };

  if (outFile) {
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, JSON.stringify(plan, null, 2) + '\n', 'utf8');
  }
  return { ok: true, plan, outFile: outFile || null, usage: r.usage, attempt: r.attempt };
}

export { buildFixPlanTask as _buildTask, validateFixPlan as _validate };
