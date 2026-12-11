// 规则：异步失败被吞掉 —— `.catch(() => {})` 这一类。
//
// ── 为什么需要单独一条规则 ────────────────────────────────────────
//
// 现有 silent-catch 只看 `try { } catch { }`。而现代代码里异常越来越少走 try，
// 越来越多走 promise：`video.play()`、`fetch()`、`writeFile()` 全都返回 promise，
// 失败时装死的方式不是空 catch，是 **`.catch(() => {})`**。
//
// 实测来源（2026-12-11）：一个 88 行的单文件 H5 小游戏，4 处 `.play().catch(() => {})`。
// 后果链是这样的：
//   · 浏览器因为"没有用户手势"或"编码不支持"拒绝 play
//   · 拒绝被空 catch 吃掉
//   · 画面停在第一帧，BGM 不响，进度条到 100%
//   · 用户看到的是"卡住了"，开发者看到的是"代码跑过了，没有报错"
// 这 4 处没有一处会被 try/catch 规则抓到 —— 因为它们根本没有 try。
//
// ── 判据：不接词表，接后果 ────────────────────────────────────────
//
// 判"这个 handler 有没有把失败送出去"，而不是判它有没有写某个词。
// 送出去的形态：记日志 / 报事件 / 重抛 / 写用户可见输出 / 返回失败标记。
// 没送出去：
//   A. 空实现      `() => {}`、`function(){}`、只有注释（遮蔽后等同空）
//   B. 伪装成正常  `() => null` / `() => false` / `() => []` —— 调用方以为"本来就没有"
//   C. 只吞不判    `e => {}`（参数接了但不用，等同 A）
//
// ── 为什么不让注释降档（吃过一次亏）────────────────────────────────
//
// silent-catch 第一版用"注释里有没有'刻意/ignore'"来决定 severity，
// 结果同一段逻辑只因为注释措辞不同就差两个档（high / low）。
// 语义等价变形自检里，"给所有注释前加『忽略：』"能让 high 从 14 条掉到 3 条。
// 那是判词表，不是判缺陷。
//
// 所以这里：注释只降 confidence（"作者可能想过，需要人确认"），绝不降 severity。
// 档位只由两件客观事实决定：
//   1. 被吞掉的这个动作，失败时用户能不能看见（play / fetch / upload → 能）
//   2. handler 有没有留下任何痕迹（没有 → 没人能查）

import { readLines, maskSource, matchBracket, buildLineIndex, lineAt } from '../lib/scan.mjs';

export const id = 'silent-promise';
export const title = '异步失败被吞掉（.catch 空实现）';

// ── 失败会被用户看见的动作 ────────────────────────────────────────
// 判"失败之后用户看到什么"，不是判"这个 API 重不重要"：
// play 失败 → 点了没反应；fetch 失败 → 数据空着；write 失败 → 保存了但没保存上。
// 这三类都是"界面显示成功、实际没成"，比直接报错更坏。
//
// ── 前面那个点必须是可选的（2026-12-11 修）─────────────────────────
//
// 原来写的是 `/\.\s*(play|fetch|…)\s*\(/` —— 要求动作名前面**必须有一个点**。
// 于是 `window.fetch(...)` 算、`fetch(...)` 不算，`video.play(...)` 算、`play(...)` 不算。
//
// 而 `fetch(` 恰恰是浏览器里最常写的形式，谁会为了"能被检查到"去写 `window.fetch`。
// 实测（同一天，两种写法各跑一遍）：
//   fetch('/api/warm').catch(() => {})      → medium  ← 判成"用户看不见"
//   window.fetch('/api/warm').catch(() => {}) → high
//   play().catch(() => {})                  → medium
//   video.play().catch(() => {})            → high
// 也就是说：**同一件事，换个写法就从红灯变灰灯**，而且躲开的是最常见的那种写法。
// 这不是精度问题，是"这条规则实际上只覆盖了一半代码"。
//
// 那么把点放开，会不会误把 `preload(` `myload(` 认成 `load(`？用 `(?:^|[^.\w$])` 卡住
// 左边界，`preload(` 里的 `load` 前一个字符是 `e`（属于 \w），匹配不上。
// 多级成员（`fs.promises.writeFile(`）由 `(?:[\w$]+\s*\.\s*)*` 一路吃掉。
const USER_VISIBLE = /(?:^|[^.\w$])(?:[\w$]+\s*\.\s*)*(play|pause|load|fetch|request|upload|send|submit|write|writeFile|save|copy|share|open|readFile|json|text|blob)\s*\(/;

// ── 痕迹：失败被送出去了 ─────────────────────────────────────────
// 只要 handler 里出现这些，就算有痕，不报。
const TRACE = [
  /\bconsole\s*\.\s*(error|warn|log|info|debug|trace)\b/,
  /\b(logger|log|warn|note|trace|debug|report|reportError|notify|captureException)\s*\(/,
  /\bthrow\b/,
  /\b(Sentry|Bugsnag|datadog|track)\b/,
  /\bres\s*\.\s*(write|json|send|end)\s*\(/,
  /\bsetState\s*\(\s*\{[^}]*\berror\b/,   // React 里把错误写进 state 也算送出去
  /\b(alert|toast|message\.|notification)\b/,
  // 失败作为数据返回（和 silent-catch 的 FAIL_RESULT 同一口径）：
  // `catch (e) { return { ok:false, error: e.message } }` 是送出去，不是吞掉。
  /\bok\s*:\s*false\b/, /\berror\s*[:=]/, /\breason\s*[:=]/, /\breturn\s+false\b/,
];

// ── 伪装：失败变成一个"看起来正常"的值 ────────────────────────────
// 空数组不好判（有人的确想"没有就空"），只认这几个明确的假值。
const FAKE_VALUE = /^\s*\(?\s*[^)]*\)?\s*=>\s*(null|undefined|false|0|''|""|``)\s*;?\s*$/;

export function run(file, src) {
  const masked = maskSource(src);
  const lines = readLines(src);
  const lineOf = buildLineIndex(src);
  const findings = [];

  // handler 的"体"：箭头函数的 {} 或函数表达式 {}
  // 返回 { empty, fake, trace, hasParam, bodyStart, bodyEnd }
  const analyzeHandler = (argStart, argEnd) => {
    const arg = masked.slice(argStart, argEnd);
    const raw = src.slice(argStart, argEnd);

    // 参数接不接都无所谓 —— 接了不用和没接是同一件事
    const hasParam = /\(\s*[A-Za-z_$][\w$]*\s*[,)]/.test(arg) || /^\s*[A-Za-z_$][\w$]*\s*=>/.test(arg);

    const braceAt = arg.indexOf('{');
    if (braceAt !== -1) {
      const close = matchBracket(arg, braceAt);
      const body = close === -1 ? arg.slice(braceAt + 1) : arg.slice(braceAt + 1, close);
      const empty = body.trim() === '';
      const trace = TRACE.some(re => re.test(body));
      return { empty, fake: false, trace, hasParam, body, raw };
    }

    // 没有 {}：`() => value` 这种表达式体
    const fake = FAKE_VALUE.test(arg);
    const trace = TRACE.some(re => re.test(arg));
    return { empty: fake, fake, trace, hasParam, body: arg, raw };
  };

  // 顺着语句往前找"被 .catch 的那个调用"，判失败可见性
  //
  // ── 不能按字符数截（2026-12-11 修）──────────────────────────────
  //
  // 原来是"往前取 300 字，停在最后一个 `;`"。这条在短链上没问题，一遇到
  // 真实的 promise 链就散架，因为链中间那段 `.then(body)` 只要有语句，
  // 那个 `;` 就把整条链切断，只剩一截 `})`：
  //
  //   fetch('/api/product/listAdmin', {...})
  //     .then(function(r){ return r.json() })
  //     .then(function(d){
  //       var subs = (d.data && d.data.subCategories) || {};   ← 这个 ; 成了切点
  //       if (subs.list) subs.list.forEach(function(c){...});
  //     }).catch(function(){});
  //
  // 实测这一条切出来的 `expr` 是 `"\n      }"`，于是 `fetch` 永远看不见 →
  // 一整个真项目（473 个文件）里 36 条这样的吞异常全被判成 medium，
  // 而 medium 不进灯板 → **这条规则在真实代码上只覆盖了一部分**。
  // （这个 36 是改完回测出来的数：升级 36 条，降级 0 条。）
  //
  // 所以改成**沿表达式往回走**，不再猜长度：
  //   · 括号配平：遇到 `)` `]` `}` 记深度 +1，遇到对应的开括号 -1；
  //     在深度 0 上撞到开括号，说明已经出了本语句（进了外层容器）→ 停
  //   · 深度 0 上的 `;` `=` 是语句/赋值边界 → 停
  //   · 深度 0 上的换行：只有右边已经收上来的部分以 `.` 开头才算"链还在续"，
  //     否则当语句边界 → 停（这样 `save(x)\ndoAsync().catch()` 不会把 save 算进来）
  // 上限 4000 字只是防呆，正常链远小于这个数（实测最长的一条 2276 字，就是那条
  // `.then(d => {...})` 里塞了整个配置合并逻辑的）。
  const visitable = (idx) => {
    const LIMIT = 4000;
    let p = idx - 1;
    let depth = 0;
    while (p >= 0 && idx - p <= LIMIT) {
      const c = masked[p];
      if (c === ')' || c === ']' || c === '}') depth++;
      else if (c === '(' || c === '[' || c === '{') {
        if (depth === 0) break;
        depth--;
      } else if (depth === 0) {
        if (c === ';' || c === '=') break;
        if (c === '\n') {
          const got = masked.slice(p + 1, idx).trim();
          if (got && !got.startsWith('.')) break;
        }
      }
      p--;
    }
    return USER_VISIBLE.test(masked.slice(p + 1, idx));
  };

  // ── 外层有没有兜住 ──────────────────────────────────────────────
  //
  // 这条不能用"我觉得"来定，用实测数字：第一版没有这个判断，
  // 在体检工具自己身上报出 5 条 high，逐条看下去全是这种形态 ——
  //
  //   try { const body = await r.json().catch(() => null); ... }
  //   catch (e) { console.error('回放失败', e); }        ← 外层已经记了
  //
  // 内层的 `() => null` 确实丢了"是 JSON 坏了还是请求失败了"这个区分，
  // 但**失败本身没有消失**：外层 catch 把它变成一条日志和一句用户可见的话。
  // 把它算成 high「没人能查」，就等于把"失败被合并了"报成"失败被吞了" ——
  // 前者是精度问题，后者是断链问题，不能混。
  //
  // 所以：包在一个**catch 有痕的 try** 里 → 不报。
  // catch 是空的、或者只有 finally → 照样报（那种情况失败是真的消失了）。
  const insideHandledTry = (idx) => {
    let from = 0;
    const tryRe = /\btry\s*\{/g;
    let best = null;
    let mm;
    while ((mm = tryRe.exec(masked)) !== null) {
      const braceAt = mm.index + mm[0].length - 1;
      const close = matchBracket(masked, braceAt);
      if (close === -1 || close < idx) continue;      // 不在这个 try 体里
      if (braceAt > idx) break;
      best = { braceAt, close };
    }
    if (!best) return false;

    // try 体之后必须是 catch(...){ ... }
    const after = masked.slice(best.close + 1);
    const cm = after.match(/^\s*catch\s*(?:\([^)]*\))?\s*\{/);
    if (!cm) return false;
    const cBrace = best.close + 1 + cm[0].length - 1;
    const cClose = matchBracket(masked, cBrace);
    if (cClose === -1) return false;
    const cBody = masked.slice(cBrace + 1, cClose);
    return cBody.trim() !== '' && TRACE.some(re => re.test(cBody));
  };

  // ── 伪装成 null/false 之后，那个值有没有被检查 ──────────────────
  //
  // 这一条也是被实测逼出来的。同一批命中里有两类完全不同的东西：
  //
  //   // 真吞：值没人看
  //   video.play().catch(() => {});                    ← 没有返回值，也没有下文
  //
  //   // 假吞：值立刻被检查了
  //   const dir = await native().catch(() => null);
  //   if (dir) { $('#target').value = dir; }           ← 失败在这里被处理掉了
  //
  // 后者把"picker 失败了"变成了"用户没选"，然后什么也不做 —— 语义仍然丢了，
  // 但**失败没有消失**，它变成了一个被正确处理的分支。把它算成 high「没人能查」
  // 就是拿形式当后果，和 silent-catch 第一版犯的错一样。
  //
  // 所以：兜了假值 → 找这个值在后面的用法。有检查（!x / x && / if (x) / x == null /
  // x ?? / x ?.）就放过；一路没人看，才报。
  const valueCheckedLater = (idx, name) => {
    if (!name) return false;
    const esc = name.replace(/\$/g, '\\$');
    const tail = masked.slice(idx, Math.min(masked.length, idx + 1200));
    const checks = [
      new RegExp(`!\\s*${esc}\\b`),
      new RegExp(`\\b${esc}\\s*(===?|!==?)\\s*null`),
      new RegExp(`\\b${esc}\\s*(\\|\\||&&|\\?\\?)`),
      new RegExp(`\\b${esc}\\s*\\?`),
      new RegExp(`\\b${esc}\\s*\\?\\.`),
      new RegExp(`if\\s*\\(\\s*${esc}\\s*\\)`),
      new RegExp(`\\btypeof\\s+${esc}\\b`),
    ];
    return checks.some(re => re.test(tail));
  };

  // 这条语句被赋给了谁（`const body = await r.json().catch(...)` → body）
  //
  // 用"前面最后一个 const/let/var"而不是"从行首匹配到 ="，是因为右边可能自带 `=>`：
  //   const r = await fetch(url).then(x => x.json()).catch(() => null)
  // 从行首匹配 `[^=]*=` 会在 `x =>` 那个等号处截断，名字就取不到 ——
  // 名字取不到的后果是"后面检查没检查"这件事判不了，于是一条正常的代码被报成 high。
  const assignedName = (idx) => {
    const head = masked.slice(Math.max(0, idx - 300), idx);
    const re = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]*)?=/g;
    let last = null;
    let mm;
    while ((mm = re.exec(head)) !== null) last = mm[1];
    return last;
  };

  const report = (idx, h) => {
    if (insideHandledTry(idx)) return;   // 外层把它送出去了，见上面的实测说明
    // 伪装的假值：后面被检查过就不报（见 valueCheckedLater 的说明）
    if (h.fake && valueCheckedLater(idx, assignedName(idx))) return;
    const ln = lineOf(idx);
    const visible = visitable(idx);
    const intentNote = /\/\/|\/\*/.test(h.raw);
    const kind = h.fake ? '把失败兜成一个正常值' : '空实现';
    findings.push({
      rule: id,
      severity: visible ? 'high' : 'medium',
      // 注释只降置信度，不降档位 —— 理由见文件头
      confidence: intentNote ? 'medium' : 'high',
      file,
      line: ln,
      evidence: lineAt(lines, ln),
      message: `异步失败被吞掉（${kind}）`,
      why: visible
        ? '这段链路上失败的是用户能直接感知的动作（播放/请求/读写）。'
          + '失败时界面仍然显示"正常"，用户以为是自己点错了或卡住了，日志里一个字都没有'
        : '失败被完全丢弃，线上不会留下任何痕迹。'
          + '这段链路出问题时，只能靠"复现不了"来猜',
      fix: h.fake
        ? '别用假值兜底：让它抛、或者返回带 ok:false 的结果，让调用方必须处理'
        : '最少记一行（console.warn / logger.warn），或者给用户一个兜底提示。'
          + '真的无所谓的话，写个有意义的注释说明为什么无所谓 —— 但档位不会因此变',
      note: intentNote
        ? '这段 handler 里有注释。注释是自述不是证据：档位按行为定，请人工确认那句"无所谓"是否成立'
        : undefined,
    });
  };

  // ── 1. .catch(handler) ────────────────────────────────────────
  const catchRe = /\.\s*catch\s*\(/g;
  let m;
  while ((m = catchRe.exec(masked)) !== null) {
    const parenAt = m.index + m[0].length - 1;
    const close = matchBracket(masked, parenAt);
    if (close === -1) continue;
    const h = analyzeHandler(parenAt + 1, close);
    if (h.trace || !h.empty) continue;
    report(m.index, h);
  }

  // ── 2. .then(onOk, onFail) 里第二个参数空实现 ─────────────────
  // 和 .catch 是同一件事的另一种写法，不能漏 —— 漏了等于"换个写法就躲过去了"，
  // 而这正是所有基于模式匹配的检查器最常见的逃逸路径。
  const thenRe = /\.\s*then\s*\(/g;
  while ((m = thenRe.exec(masked)) !== null) {
    const parenAt = m.index + m[0].length - 1;
    const close = matchBracket(masked, parenAt);
    if (close === -1) continue;
    const argsStart = parenAt + 1;
    // 找顶层逗号
    let depth = 0, comma = -1;
    for (let i = argsStart; i < close; i++) {
      const c = masked[i];
      if ('([{'.includes(c)) depth++;
      else if (')]}'.includes(c)) depth--;
      else if (c === ',' && depth === 0) { comma = i; break; }
    }
    if (comma === -1) continue;
    const h = analyzeHandler(comma + 1, close);
    if (h.trace || !h.empty) continue;
    report(m.index, h);
  }

  return findings;
}
