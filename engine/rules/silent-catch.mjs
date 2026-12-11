// 规则：静默 catch —— 异常被捕获之后，失败有没有"送出去"。
//
// ── 这条规则重写过一次，原因值得记下来 ──────────────────────────────
//
// 第一版判据是"catch 块里有没有引用异常变量"。在一个真实项目上跑出 70 条，
// 逐条核对后只有 1 类是真正危险，其余 68 条全是**正确写法**：
//
//   catch (err) { return { ok: false, reason: err.code } }   ← 失败作为数据传出
//   catch (err) { return false }                              ← 明确失败信号
//   catch (err) { out.badLines += 1; continue }               ← 计量了
//   catch (e)   { res.write('[data: error]') }                ← 已经写给用户了
//   catch (err) { /* 尽力：解不掉就让下面的 rename 报真实原因 */ } ← 刻意，且失败会在下一行暴露
//
// 这些写法连异常变量都没引用，但它们**把失败送出去了**。拿"引用没引用 e"
// 当判据，本质是在检查形式，不是检查后果 —— 而后果才是要命的东西。
//
// 更要紧的是：同一批代码里有一处真危险，
//   catch (e) { existing = {}; }                 // 配置读不出来 ⇒ 当空的
//   writeFileSync(f, {...existing, ...patch});   // 然后把空配置覆盖写回去
// 旧版只给了它 medium，和那 68 条无害的混在一起，谁也看不见。
//
// ── 现在的判据：失败有没有后果，后果是哪一类 ────────────────────────
//
//   A. 静默   失败没有产生任何可观测后果（空块 / 只有注释）
//             → 这是原本要抓的东西
//   B. 伪装   失败被变成一个"看起来正常"的返回值（数量兜成 0、内容兜成空）
//             调用方分不清"本来没有"和"读失败了"→ 断链从这一行开始
//   C. 破坏   静默之后，那个被兜底的值又被写回磁盘 → 原有数据被覆盖，且无人知道
//             → 这是最重的一类，旧版完全没抓
//
// 有痕（引用异常 / 记日志 / 记事件 / 计数器 / 写用户输出 / 返回失败标记）→ 不报。
// 注释里声明了意图（尽力 / ignore / 不影响 / 让下面报 / 仅打印）→ 降为 low 待核，
// 但不隐藏。降级而不是消失，因为"作者说他是故意的"和"它真的安全"是两件事。

import { readLines, maskSource, matchBracket, buildLineIndex, lineAt } from '../lib/scan.mjs';

export const id = 'silent-catch';
export const title = '异常被吞掉，失败不留痕';

// ── 痕迹 1：把失败写进日志 / 事件 / 用户输出 / 重抛 ────────────────────
// 这些调用一旦出现，就说明这条通道的失败会被某个人（用户、运维、调用方）看到。
const TRACE_CALLS = [
  /\bconsole\s*\.\s*(error|warn|log|info|debug)\b/,
  /\b(logger|trace|warn|note)\s*\(/,
  /\bappendEvent\s*\(/, /\bF\s*\.\s*note\s*\(/,
  /\bres\s*\.\s*(write|json|send|end)\s*\(/,      // 写给前端：用户看得见
  /\bthrow\b/,                                    // 重抛也是送出去
];

// ── 痕迹 2：返回值里明确表达了"这次没成功" ────────────────────────────
// 这里只收**布尔/状态语义**的失败标记。
//
// 为什么不收 `return null` / `return []` / `return 0`：
// 它们在"查询/取值"函数里是**伪装**，不是痕迹 —— 调用方拿到 null，
// 分不清"本来没有"和"查询失败了"。埋雷样本里那个 findUser 就是这么丢的。
// 而 `return false` 不一样：返回布尔值的函数，false 天然就是"没成功"，
// 调用方一定会去看。这两种不能混为一谈，混了就是 68 条噪音的来源。
const FAIL_RESULT = [
  /\bok\s*:\s*false\b/, /\breason\s*[:=]/, /\berror\s*[:=]/, /\bfailed\s*[:=]/,
  /\breturn\s+false\b/, /\breturn\s+-\s*1\b/,
];

// ── 伪装：把失败兜成一个"看起来正常"的空值 ────────────────────────────
const FAKE_EMPTY = /\breturn\s+(null|undefined|0|''|""|\[\]|\{\})\b/;

// ── 痕迹 3：计量（把"失败了几次"记下来也算留痕）────────────────────────
const COUNTER = [
  /\w*(bad|fail|error|skip|miss|lost|drop)\w*\s*(\+=\s*1|\+\+)/i,
  /\.push\s*\(/,
];

// ── 注释里声明了意图：说明作者想过，不是漏了 ──────────────────────────
//
// 这只是**降级**依据，不是豁免依据：命中的降到 low 待核，仍然出现在清单里。
// 因为"作者写了他认为无害"和"它真的无害"是两件不同的事，前者只是证据，不是结论。
//
// 词表为什么长成这样：它是从真实代码里"能用一句话说清为什么可以不报"的说法收来的。
// 一开始只有六七个词，实测漏掉了很多**明显刻意**的注释，比如
//   catch { /* 前端断了不能影响主流程 */ }
//   catch { /* 杀不掉就退回普通 kill，至少别卡住 */ }
// 这两条作者已经写得很清楚，却因为"不能影响"不等于"不影响"而判成 high ——
// 判据比人的阅读能力更窄时，报出来的就只是"词表没覆盖"，不是问题。
//
// 收录标准：这句话在说"失败的后果我已评估过，且可接受"。
// 不收录"跳过了""继续"这类，它们太泛，可能是掩盖。
const INTENT_NOTE = /(尽力|忽略|ignore|不影响|不能影响|不能因此|不能挂|别卡住|退回|无关|最坏|没关系|无所谓|允许|仅打印|让下面|报真实原因|仍然可用|无妨|不必|不用管|不算错|不算|不能再抛|算了)/i;

// ── 破坏性写：这些调用会改变磁盘上的东西 ──────────────────────────────
const DESTRUCTIVE = [
  'writeFileSync', 'appendFileSync',
  'renameSync', 'unlinkSync', 'rmSync', 'rmdirSync',
  'truncateSync', 'copyFileSync', 'mkdirSync',
];

const hasAny = (res, s) => res.some(re => re.test(s));

// 取某个调用在文本里的第一个实参（够用：目标路径几乎都写在第一个参数）
function firstArgOf(code, fnName, from = 0) {
  const re = new RegExp(`\\b${fnName}\\s*\\(`);
  const m = re.exec(code.slice(from));
  if (!m) return null;
  const start = from + m.index + m[0].length;
  let depth = 0, i = start;
  for (; i < code.length; i++) {
    const c = code[i];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') { if (depth === 0) break; depth--; }
    else if (c === ',' && depth === 0) break;
  }
  return code.slice(start, i).replace(/\s+/g, '');
}

// catch 块里被赋值的标识符（`x = ...`，排除 == / === / <= / >= / =>）
function assignedNames(bodyMasked) {
  const out = new Set();
  const re = /(^|[^=<>!+\-*/%&|^.])([A-Za-z_$][\w$]*)\s*=(?![=>])/g;
  let m;
  while ((m = re.exec(bodyMasked)) !== null) out.add(m[2]);
  out.delete('const'); out.delete('let'); out.delete('var');
  return out;
}

// ── 真危险：读一个文件 → 失败 → 当空的 → 写回**同一个文件** ─────────────
//
// 这个模式窄，但它才是"数据丢失"。放宽一点点就会满屏误报，实测过：
//   catch (err) { backup = ''; }   ← 把"备份路径"兜空
//   之后 writeFileSync(另一个文件, { ..., backup })  ← 如实记下"没备份成"
// 这不是危险，把两者混在一起，6 条 critical 里 5 条是假的。
//
// 判据落在"同一个目标"上：
//   · try 块里对 X 做过 readFileSync / readFile
//   · catch 之后对 X 做过 writeFileSync / appendFileSync / truncateSync
//   · X 的路径表达式文本相同（忽略空白）
// 三条同时成立才是覆盖写。
function overwriteSameTarget(src, masked, tryBody, catchEnd, names) {
  if (!names.size) return null;

  const readTarget = firstArgOf(tryBody, 'readFileSync') || firstArgOf(tryBody, 'readFile');
  if (!readTarget) return null;

  const after = masked.slice(catchEnd, catchEnd + 800);
  for (const fn of ['writeFileSync', 'appendFileSync', 'truncateSync']) {
    const w = firstArgOf(after, fn);
    if (w && w === readTarget) {
      return { target: readTarget, via: fn };
    }
  }
  return null;
}

// 往上找配对的 try 块，用来判断"这个函数本来在干什么"
// 取值/查询型的 try 兜成空值，比动作型的更危险。
function tryBodyBefore(masked, catchStart) {
  const before = masked.slice(0, catchStart);
  const tryIdx = before.lastIndexOf('try');
  if (tryIdx < 0) return null;
  const braceIdx = masked.indexOf('{', tryIdx);
  if (braceIdx < 0 || braceIdx > catchStart) return null;
  const closeIdx = matchBracket(masked, braceIdx);
  if (closeIdx < 0 || closeIdx > catchStart) return null;
  return masked.slice(braceIdx + 1, closeIdx);
}

export function run(file, src) {
  const masked = maskSource(src);
  const lines = readLines(src);
  const lineOf = buildLineIndex(src);
  const findings = [];

  // 两种写法都要认：
  //   catch (err) { ... }   ← 绑定了异常
  //   catch { ... }         ← ES2019 可选绑定（现代 lint 普遍建议"不用就别绑"）
  //
  // 原来这里写的是 `catch\s*\(\s*([A-Za-z_$][\w$]*)?\s*\)\s*\{`，**要求必须有括号**，
  // 于是 `catch {` 一个都看不见。这不是"这些写法没问题"，是**根本没扫到**。
  // 实测在本仓库自己身上：36 个 `catch (`、31 个 `catch {`，
  // 因为看不见后者，113 个 catch 报出 0 条 —— 看起来"很干净"，实际漏了三分之一。
  const catchRe = /\bcatch\s*(?:\(\s*([A-Za-z_$][\w$]*)?\s*\))?\s*\{/g;
  let m;
  while ((m = catchRe.exec(masked)) !== null) {
    const varName = m[1];
    const braceIdx = m.index + m[0].length - 1;
    const closeIdx = matchBracket(masked, braceIdx);
    if (closeIdx < 0) continue;

    const bodyMasked = masked.slice(braceIdx + 1, closeIdx);
    const bodyRaw = src.slice(braceIdx + 1, closeIdx);
    const ln = lineOf(m.index);

    // ── 先看有没有痕。有痕就不报，这是上一版 68 条噪音的来源 ──────────
    const usesVar = varName
      ? new RegExp(`(^|[^.\\w$])${varName.replace(/\$/g, '\\$')}(?![\\w$])`).test(bodyMasked)
      : false;
    if (usesVar) continue;                          // 引用了异常本身
    if (hasAny(TRACE_CALLS, bodyMasked)) continue;  // 记日志 / 写用户 / 重抛
    if (hasAny(FAIL_RESULT, bodyMasked)) continue;  // 返回值里带了失败
    if (hasAny(COUNTER, bodyMasked)) continue;      // 计量了

    const codeLines = bodyMasked.split('\n').map(s => s.trim()).filter(Boolean);
    const rawLines = bodyRaw.split('\n').map(s => s.trim()).filter(Boolean);
    const hasIntentNote = INTENT_NOTE.test(bodyRaw);

    // try 体本来在干什么 —— 两个分支都要用，算一次。
    //   "取值"（return 表达式/变量）→ 失败了调用方拿到缺失值，断链从这里开始
    //   "动作"（写、删、改名）→ 空值只是附带，影响局部
    const tryBody = tryBodyBefore(masked, m.index) || '';
    const wasReading = /\breturn\s+(?!true|false|-?\d+$)/.test(tryBody)
      && !DESTRUCTIVE.some(fn => tryBody.includes(fn + '('));

    // ── 注释的定位：影响"我有多确定"，不影响"这有多严重" ──────────
    //
    // 之前这里是 `severity = hasIntentNote ? 'low' : 'high'` —— 注释措辞直接定档。
    // 后果实测（语义等价变形自检，只改注释、代码零改动）：
    //   清空所有注释体  → high 从 14 涨到 32（作者没留话，全部升档）
    //   所有注释前加"忽略：" → high 从 14 降到 3（一句话全降档）
    // 同一段逻辑两行并列：
    //   } catch { /* 日志写不了也不能因此挂掉 */ }          → low
    //   } catch { /* GUI 模式下没有 stdout */ }              → high
    // 两行是同一个心智（写日志失败无所谓），差两个档，差别只在词表里有没有那几个字。
    //
    // 这不是精度问题：一个能被措辞骗过的红灯，统计的是词表，不是缺陷。
    // 所以档位只由 catch 体的行为决定（留没留痕、兜的是不是"看起来正常"的值、
    // try 本来是取值还是动作），注释只降 confidence —— 作者说"我想过"，
    // 说明这事需要人去确认，但"他想过"和"他真想过"是两件事，不能让前者给后者降级。
    const intentWhy = hasIntentNote
      ? '注释声明了这是刻意的 —— 注释是自述不是证据，档位仍按行为定，需人工确认该声明是否成立'
      : '';

    let severity, kind, why, fix;

    if (codeLines.length === 0) {
      // A. 完全静默：catch 体里一个字都没有
      severity = wasReading ? 'high' : 'medium';
      kind = '空 catch / 只有注释';
      why = wasReading
        ? '异常被完全丢弃，而这段 try 本来是**取值**：失败时调用方拿到的是缺失/旧值，'
          + '分不清"本来没有"和"读失败了"，线上也不会有任何痕迹'
        : '异常被完全丢弃。这条通道失败时，线上不会有任何痕迹，也没人能从代码看出这里失败过';
      if (intentWhy) why += '；' + intentWhy;
      fix = '至少记一行：console.warn 或团队自己的 note()，把失败和上下文留下';
    } else {
      // 块里有代码，但既没引用异常、也没记日志、也没把失败写进返回值
      const assigned = assignedNames(bodyMasked);

      // C. 静默之后又拿兜底值去覆盖同一个文件 —— 数据会被抹掉
      const danger = overwriteSameTarget(src, masked, tryBody, closeIdx + 1, assigned);
      if (danger) {
        severity = 'critical';
        kind = `读失败当空写回同一文件（${danger.via}）`;
        why = `\`${danger.target}\` 读失败时被兜成默认值，紧接着用 ${danger.via} 写回**同一个路径**。`
          + '结果是"读不出来"被当成"本来是空的"，原有内容被静默覆盖 —— 这是数据丢失，不是降级';
        if (intentWhy) why += '；' + intentWhy;
        fix = '读失败必须与"确实是空"区分开：让 catch 返回失败标记并中止写入，别用兜底值继续写';
      } else {
        // B. 伪装：把失败变成看起来正常的值
        const fakeReturn = FAKE_EMPTY.test(bodyMasked);
        const fakeAssign = /(=\s*(0|''|""|\[\]|\{\}|null)\b)/.test(bodyMasked);
        const fakes = fakeReturn || fakeAssign;

        // 返回值被兜成空值时，看这个函数本来在干什么：
        //   try 里是"取值" → 调用方拿不到区分信息 → high
        //   try 里是"动作" → 空值只是附带 → medium
        severity = (fakes && wasReading && fakeReturn) ? 'high' : 'medium';
        kind = fakes ? '失败被兜成"看起来正常"的值' : '有兜底但失败无痕';
        why = fakes
          ? '兜底值是 0 / 空串 / 空数组 / null 这类"看起来正常"的东西，调用方分不清"本来没有"和"读失败了"，'
            + '断链会从这一段开始，而日志里查不到任何东西'
          : '兜底逻辑覆盖了失败，但失败原因没有留下。同一段代码反复降级时，没人会发现';
        if (intentWhy) why += '；' + intentWhy;
        fix = '兜底逻辑之前先留一行痕，把异常和当时的输入记下来';
      }
    }

    findings.push({
      rule: id,
      severity,
      // 置信度：作者写了"我想过"，我就不能说自己很确定这是漏的。
      // 这是注释唯一该影响的东西。
      confidence: hasIntentNote ? 'medium' : 'high',
      file,
      line: ln,
      evidence: lineAt(lines, ln),
      message: `${kind}${varName ? `（catch (${varName})）` : '（无绑定变量）'}`,
      why,
      fix,
      bodyLines: rawLines.slice(0, 3).map(s => s.slice(0, 80)),
    });
  }
  return findings;
}
