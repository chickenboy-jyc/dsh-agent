// 轻量源码扫描工具：零依赖，只做三件事
// 1) 屏蔽注释与字符串内容，但保持长度和换行 → 行号列号完全对齐
// 2) 括号配对找块
// 3) 逐行索引

export function readLines(text) {
  return text.split(/\r?\n/);
}

// 屏蔽注释与字符串内容，保持字符数不变（换行也保留）
// 目的：在净化文本上做模式匹配，不会被注释里的 .test( 或字符串里的括号误导
//
// 实现上用"分段拼接"而不是 `src.split('')`：
// 后者会把一个 10MB 文件变成 1000 万个单字符元素的数组，光分配和 join 就占掉
// 整个扫描 61% 的时间（CPU 采样实测，一个 10MB 的 smoke dump 单文件要 88 秒）。
// 分段拼接只把需要屏蔽的区间换成等长空格，其余原样切片，整体 O(n)。
export function maskSource(src) {
  const n = src.length;
  const parts = [];
  let last = 0;
  let i = 0;

  // 把 [from, to) 换成等长空格，换行保留 —— 行号列号必须完全对齐
  const blank = (from, to) => {
    if (to <= from || from < last) return;
    parts.push(src.slice(last, from));
    parts.push(src.slice(from, to).replace(/[^\n]/g, ' '));
    last = to;
  };
  const done = () => {
    parts.push(src.slice(last));
    return parts.join('');
  };

  while (i < n) {
    const c = src[i];
    const c2 = src[i + 1];

    // 行注释
    if (c === '/' && c2 === '/') {
      const end = src.indexOf('\n', i);
      const e = end === -1 ? n : end;
      blank(i, e);
      i = e;
      continue;
    }
    // 块注释
    if (c === '/' && c2 === '*') {
      const end = src.indexOf('*/', i + 2);
      const e = end === -1 ? n : end + 2;
      blank(i, e);
      i = e;
      continue;
    }
    // 字符串 / 模板串
    if (c === '"' || c === "'" || c === '`') {
      const quote = c;
      let j = i + 1;
      while (j < n) {
        if (src[j] === '\\') { j += 2; continue; }
        if (src[j] === quote) break;
        // 模板串里的 ${} 内容保持原样会被误伤，这里整段屏蔽，代价是漏检模板串内的表达式
        j++;
      }
      const e = Math.min(j + 1, n);
      blank(i + 1, e - 1);   // 保留首尾引号，方便识别"这里是字符串"
      i = e;
      continue;
    }
    // 正则字面量：靠前一个"非空白字符"判断是除号还是正则开头
    if (c === '/') {
      let p = i - 1;
      while (p >= 0 && (src[p] === ' ' || src[p] === '\t')) p--;
      const prev = p >= 0 ? src[p] : '\n';
      // 前面是值结尾 → 除号；否则可能是正则
      const afterValue = /[\w$)\]]/.test(prev);
      const kw = src.slice(Math.max(0, p - 8), p + 1).match(/(\w+)$/);
      const afterKeyword = kw && /^(return|typeof|case|in|of|delete|void|new|do|else|yield|await|instanceof)$/.test(kw[1]);
      if (!afterValue || afterKeyword) {
        let j = i + 1, inClass = false;
        while (j < n) {
          const ch = src[j];
          if (ch === '\\') { j += 2; continue; }
          if (ch === '[') inClass = true;
          else if (ch === ']') inClass = false;
          else if (ch === '/' && !inClass) break;
          else if (ch === '\n') { j = -1; break; }
          j++;
        }
        if (j > 0) {
          blank(i + 1, j);
          // 正则的修饰符（i / g / m / y / s / u / d）也一并屏蔽。
          // 不屏蔽的话 `/^[0-9a-f]{24}$/i.test(x)` 里的 `i` 会被当成变量名，
          // 进而报出"`i` 是数字却被当正则用"这种纯假阳性。
          let k = j + 1;
          while (k < n && /[a-z]/.test(src[k])) k++;
          blank(j + 1, k);
          i = k;
          continue;
        }
      }
    }
    i++;
  }
  return done();
}

// 从 openIdx（指向 { 或 ( 或 [）开始，返回配对闭合位置
export function matchBracket(masked, openIdx) {
  const open = masked[openIdx];
  const pairs = { '{': '}', '(': ')', '[': ']' };
  const close = pairs[open];
  if (!close) return -1;
  let depth = 0;
  for (let i = openIdx; i < masked.length; i++) {
    const c = masked[i];
    if (c === open) depth++;
    else if (c === close) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

// 每行起始偏移（1-based 行号 → starts[n-1]）
// 不能用 split('\n').join('\n').length 反推：文件是 CRLF 时每行少 1 个字符，
// 累计下来偏移全部错位，检查窗口整个偏掉 —— 那会得出"这里没校验"的假结论。
export function lineStarts(src) {
  const starts = [0];
  for (let i = 0; i < src.length; i++) if (src[i] === '\n') starts.push(i + 1);
  return starts;
}

// 把偏移量换算成行号（1-based）
export function buildLineIndex(src) {
  const starts = [0];
  for (let i = 0; i < src.length; i++) if (src[i] === '\n') starts.push(i + 1);
  return (offset) => {
    let lo = 0, hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= offset) lo = mid; else hi = mid - 1;
    }
    return lo + 1;
  };
}

// 收集函数作用域范围（含形参名）。
// 没有它，类型检查就只能在"全文件"上比对同名变量 ——
// 而 `d` / `x` / `r` 这种短名字在 2.9 万行里会被几十个函数各自重声明，
// 结果是几百条假阳性。这是必须做的，不是优化。
export function buildScopes(masked) {
  const scopes = [];
  const pats = [
    /\bfunction\s*[A-Za-z_$][\w$]*\s*\(([^)]*)\)\s*\{/g,
    /\bfunction\s*\(([^)]*)\)\s*\{/g,
    /(?:async\s*)?\(([^)]*)\)\s*=>\s*\{/g,
    /(?:async\s*)?\b([A-Za-z_$][\w$]*)\s*=>\s*\{/g,
    // 对象/类里的方法简写：`async handle(ctx) {` / `if (x) {` 也会被收进来，
    // 多收无害（它确实是块作用域），漏收才是问题 —— 漏收会导致作用域查询失败，
    // 于是同名变量跨函数比对，几百条假阳性。
    /(?:^|[,{;]|\b(?:async|static|get|set)\b)\s*([A-Za-z_$][\w$]*)\s*\(([^)]*)\)\s*\{/g,
  ];
  for (const re of pats) {
    let m;
    while ((m = re.exec(masked)) !== null) {
      // 第 5 条模式第 1 组是方法名，第 2 组才是形参
      const isShorthand = re === pats[4];
      const paramsRaw = isShorthand ? (m[2] || '') : (m[1] || '');
      // 控制流关键字不能被当成"方法"：`if (list) {` 里的 list 不是形参，
      // 把 if 块当作用域会让块内所有对 list 的用法都被跳过，白丢真问题。
      if (isShorthand && /^(if|for|while|switch|catch|else|do|with|return|function|await|typeof|new|delete|void|in|of)$/.test(m[1])) continue;
      const braceIdx = masked.indexOf('{', m.index + m[0].length - 1);
      if (braceIdx < 0) continue;
      const closeIdx = matchBracket(masked, braceIdx);
      if (closeIdx < 0) continue;
      const params = new Set();
      for (const p of paramsRaw.split(',')) {
        const t = p.trim().split(/[=:]/)[0].trim();
        if (/^[A-Za-z_$][\w$]*$/.test(t)) params.add(t);
      }
      scopes.push({ start: braceIdx, end: closeIdx, params });
    }
  }

  // 表达式体箭头函数：`cards.map((c) => c.name)` 里的 `c` 也是形参。
  // 只认带花括号的箭头会漏掉这一整类，结果是 `c` 被当成外层那个 `const c = String(...)`，
  // 一报就是几十条纯假阳性。范围取 `=>` 到这条表达式结束（宁可取大，取小会漏）。
  //
  // 形参括号里必须容得下一层嵌套：`.sort((a, b) => ...)` 这种写法里，
  // 外层的 `sort(` 会先把 `(a, b` 吃掉，第一个形参 `a` 就丢了 ——
  // 于是 `a.time` 找不到自己的形参，往上撞到几千行外的 `const a = Number(...)`，
  // 报成"数字被当对象用"的 critical。而 sort/map/filter 的箭头几乎都是这个形状，
  // 所以这一条错了，等于整个项目全红。
  const exprArrows = [
    /(?:async\s*)?\(((?:[^()]|\([^()]*\))*)\)\s*=>/g,
    /(?:async\s*)?\b([A-Za-z_$][\w$]*)\s*=>/g,
  ];
  for (const re of exprArrows) {
    let m;
    while ((m = re.exec(masked)) !== null) {
      const after = m.index + m[0].length;
      // 跳过花括号体的（上面已收）
      const tail = masked.slice(after, after + 40);
      if (/^\s*\{/.test(tail)) continue;
      const body = readExpression(masked, after);
      const params = new Set();
      for (const p of (m[1] || '').split(',')) {
        const t = p.trim().split(/[=:]/)[0].trim();
        if (/^[A-Za-z_$][\w$]*$/.test(t)) params.add(t);
      }
      if (!params.size) continue;
      scopes.push({ start: after, end: after + body.length, params });
    }
  }
  // 去重（同一位置可能被多条模式命中）
  const uniq = new Map();
  for (const s of scopes) uniq.set(s.start, s);
  return [...uniq.values()];
}

// 包含该偏移的所有作用域，由内到外
export function scopesContaining(scopes, offset) {
  return scopes
    .filter(s => offset > s.start && offset < s.end)
    .sort((a, b) => b.start - a.start);
}

// 取包含该偏移的最内层作用域；顶层返回 null
export function innermostScope(scopes, offset) {
  let best = null;
  for (const s of scopes) {
    if (offset > s.start && offset < s.end) {
      if (!best || s.start > best.start) best = s;
    }
  }
  return best;
}

// 作用域查询索引：把"每次查询都过一遍全部作用域"变成"按 start 二分 + 往回走几步"。
//
// 为什么必须做：上面两个函数都是线性扫描。一个 10MB 的文件里有上万个作用域、
// 二十万次用法查询，2×10^9 次比较 = 实测 32 秒，整个工具卡死在这里。
//
// 做法：作用域按 start 排序，并预存"前缀里最大的 end"。
// 从"最后一个 start < offset 的作用域"往回走：
//   · 若前缀最大 end 已经 <= offset，说明再往前的作用域没有一个能延伸到 offset → 停
//   · 否则看它 end 是否 > offset，是就收
// 嵌套正常时走的是几层就停几次；语义与上面两个函数完全一致（start<offset<end，按 start 降序）。
export function makeScopeIndex(scopes) {
  const s = [...scopes].sort((a, b) => a.start - b.start);
  const n = s.length;
  const maxEnd = new Array(n);
  let mx = -1;
  for (let i = 0; i < n; i++) { if (s[i].end > mx) mx = s[i].end; maxEnd[i] = mx; }

  const lastStartBefore = (offset) => {
    let lo = 0, hi = n - 1, ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (s[mid].start < offset) { ans = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return ans;
  };

  const chainAt = (offset) => {
    const out = [];
    for (let i = lastStartBefore(offset); i >= 0; i--) {
      if (maxEnd[i] <= offset) break;
      if (offset < s[i].end) out.push(s[i]);   // s 已按 start 升序，倒着走就是由内到外
    }
    return out;
  };

  return {
    chainAt,
    innerAt: (offset) => {
      const c = chainAt(offset);
      return c.length ? c[0] : null;
    },
  };
}

// 从 from 开始读一条完整的表达式，直到同层的 `;` 或真正的语句结束换行。
// 存在的理由：`const x = a.filter(function (v) {` 这种跨行声明，
// 用 `[^;\n]*` 只能拿到半句，于是类型推断全错、报出一堆假阳性。
export function readExpression(src, from, maxLen = 6000) {
  let depth = 0, i = from;
  const n = Math.min(src.length, from + maxLen);
  for (; i < n; i++) {
    const c = src[i];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') { if (depth === 0) break; depth--; }
    else if (depth === 0) {
      if (c === ';') break;
      if (c === '\n') {
        // 行尾是这些东西，说明语句还没结束
        const tail = src.slice(from, i).trimEnd();
        if (/[,(?:+\-*/%&|^!<>=~]$|=>$/.test(tail)) continue;

        // 关键：行尾停在**引号或右括号**上时，语句也可能没结束。
        // 例如 `const x = a === 'b'` 换行接 `? y : z` ——
        // 单看行尾是 `'`，不在上面那张表里，于是被当成语句结束，
        // 表达式只剩 `a === 'b'`，类型被判成 boolean，
        // 接着 `x.length` 就成了"布尔当数组用"的 critical。
        //
        // 真实项目里 `const x = cond ? a : b` 满地都是，这条一错就是成百条误报。
        // 所以要看**下一行开头**：如果以运算符/分支符号开头，说明这行只是断在这里。
        // 多读只会让类型更保守（读不全会误判成具体类型，读全了才可能判成"不可知"）。
        const next = src.slice(i + 1).match(/^\s*(\S)/);
        const ch = next ? next[1] : '';
        if (ch && /[?:.+\-*/%&|^<>=,)]/.test(ch)) continue;
        break;
      }
    }
  }
  return src.slice(from, i);
}

// 取某行内容（1-based）
export function lineAt(lines, n) {
  return (lines[n - 1] || '').trim();
}

// 找出表达式末尾那次调用的方法名：`a.b.c(x)` → 'c'；不是以调用结尾 → null
// 存在的理由：`SCENE_KITS.find(k => k.t.test(s))` 里出现了 `.test(`，
// 但结果不是布尔。只有"最后一个调用是 test"才确定是布尔。
function lastCallName(v) {
  if (!v.endsWith(')')) return null;
  let depth = 0, i = v.length - 1;
  for (; i >= 0; i--) {
    if (v[i] === ')') depth++;
    else if (v[i] === '(') { depth--; if (depth === 0) break; }
  }
  if (i < 0) return null;
  const before = v.slice(0, i).match(/([A-Za-z_$][\w$]*)\s*$/);
  return before ? before[1] : null;
}

// 返回值一定是布尔的常见方法。
//
// `test` 被**故意排除**：它是正则的方法没错，但业务代码里叫 `test` 的
// 自定义方法（连接测试、用例执行）比正则 test 更多，而且往往返回对象。
// 实测：`const v = await t.test(config, token)` 后面接 `v.ok`，
// 被判成"布尔被当对象用"的 critical —— 而 v 其实是个结果对象。
// 名字太通用的方法名不能当类型证据，这是"宁漏不误"。
const BOOL_METHODS = new Set([
  'isArray', 'includes', 'startsWith', 'endsWith', 'some', 'every',
  'hasOwnProperty', 'has', 'isFinite', 'isNaN', 'isInteger', 'isSafeInteger',
]);

// `new X(...)` 只有在**构造完就结束**时才能定类型。
// 后面还接了 `.method()` 的话，结果由那个方法决定，不是构造函数决定：
//   `new RegExp(re, 'g')`          → RegExp
//   `new RegExp(re, 'g').exec(t)`  → 匹配数组（带 .index）
//   `new Map().get(k)`             → 值，类型未知
// 不作这个区分的话，`h.index`（exec 的返回值）会被报成"正则被当数组用"，
// 而那是必然误报 —— 正则上根本走不到 .index 这条。
function ctorChain(v) {
  const m = v.match(/^new\s+([A-Za-z_$][\w$]*)\s*\(/);
  if (!m) return null;
  const open = m[0].length - 1;
  const close = matchBracket(v, open);
  if (close < 0) return null;
  const after = v.slice(close + 1).trimStart();
  return { name: m[1], chained: after.startsWith('.') };
}

// 只看"同层"出现的比较运算符。
// 不这么做的后果很具体：`hist.filter(x => x.role === 'user').slice(-1)[0]`
// 里那个 `===` 在回调内部，跟整条表达式的类型毫无关系，
// 但按"出现过就算"的判法，这条声明的类型会被判成布尔。
function topLevelOps(v) {
  const found = new Set();
  let depth = 0;
  for (let i = 0; i < v.length; i++) {
    const c = v[i];
    if (c === '"' || c === "'" || c === '`') {
      const q = c; i++;
      while (i < v.length) {
        if (v[i] === '\\') { i += 2; continue; }
        if (v[i] === q) break;
        i++;
      }
      continue;
    }
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    else if (depth === 0) {
      const n1 = v[i + 1];
      if (c === '=' && n1 === '>') { i++; continue; }        // 箭头不是比较
      if ((c === '=' && n1 === '=') || (c === '!' && n1 === '=')) found.add('=');
      else if (c === '>' || c === '<') found.add('<');
    }
  }
  return found;
}

// ── 正则字面量的形状，只在这里定义一份 ────────────────────────────
//
// 抽成常量不是为了好看，是因为下面**两处**判据都必须用同一份。
// 上一轮它们一严一松，代价是一个 critical 假警报：一个完全正确的 19 行脚本
// `_check_html_js.js` 被判死刑，就因为它写了
//   const re = /<script[^>]*>([\s\S]*?)<\/script>/g;
// 上面那处松（`[^\/\n]*` 认不出 `\/`）→ 滑到 topLevelOps → 正则里的 `<` `>`
// 被当成比较运算符 → 判成 boolean → "布尔被当对象用" → critical。
// 同一个文件下面那处是紧的，一严一松，结论就反了。
const RE_BODY = String.raw`(?:[^\/\\\n]|\\.)+`;
// 标志：g i m s u y 常规，d（ES2018 hasIndices）和 v（ES2024 unicodeSets）也合法。
// 实测漏掉 d/v 的后果（2026-12-11，3095 处真实语料）：只是认不出来、退回 null
// —— 也就是"判不了"，从不误判成别的类型。所以这是**漏**不是**错**，
// 但既然标志集写在一处了，没有理由不补。
// 这里不做语义校验：u 与 v 实际互斥、标志也不许重复，真写错的代码跑不起来，
// 轮不到静态分析去管。
const RE_FLAGS = 'dgimsuyv';
const RE_LITERAL = new RegExp(String.raw`^\/${RE_BODY}\/[${RE_FLAGS}]*$`);
const RE_TEST_CALL = new RegExp(
  String.raw`^(\/${RE_BODY}\/[${RE_FLAGS}]*|new\s+RegExp\s*\((?:[^()]|\([^()]*\))*\))\s*\.\s*test\s*\(`);

// 判断一个声明右侧表达式属于哪种确定的字面量类型
// 只在"确定"时返回类型，不确定返回 null —— 这是控制假阳性的关键
//
// 代价要说清：`obj.test(x)` 这种"方法名叫 test"的调用一律不判布尔，
// 因为业务对象里叫 test 的方法大多返回对象（实测过一次，把 `v.ok` 报成
// "布尔当对象用"，全是假阳性）。
//
// 但**正则字面量**上的 test 是另一回事：`/re/.test(s)` 返回布尔是语言规定，
// 不是猜测。这条单独认，见下面的 REGEX_TEST。
export function literalType(rhs) {
  const v = rhs.trim();
  if (!v) return null;
  // ---- 直接量：确定 ----
  //
  // 中间必须允许**转义序列**，见上面 RE_BODY 的说明：少了这一层，
  // `/<\/script>/g` 这种正则认不出来，一个正确的文件会被判"不能上"。
  // 而 `<\/` 是 JS 里写 `</script>` 的唯一写法 —— 任何处理 HTML 的代码都会撞上。
  if (RE_LITERAL.test(v)) return 'RegExp';
  // ---- 可证是正则的接收者上调用 .test() → 布尔 ----
  //
  // 这条是补回来的：上一轮把 test 从"方法名定类型"里整个删掉，为了消掉
  // `obj.test(cfg)` 的假阳性，结果把最真实的形态一起删了 ——
  //   const _isSale7 = /满\d+减/.test(q);   ← 确定是布尔
  //   if (_isSale7.test(q)) ...             ← 必抛 TypeError（线上真出过）
  // 判据落在**接收者**上：只有接收者是正则字面量或 `new RegExp(...)` 才认。
  // 这样 obj.test() 仍然不判（接收者不是正则，不可证），两边都不误。
  const regTest = v.match(RE_TEST_CALL);
  if (regTest) return 'boolean';
  // new 构造：只在构造完就结束时才算这个类型（`.exec()/.get()` 之后由方法定）
  const ctor = ctorChain(v);
  if (ctor && !ctor.chained) {
    if (ctor.name === 'RegExp') return 'RegExp';
    if (ctor.name === 'Map') return 'Map';
    if (ctor.name === 'Set') return 'Set';
    if (ctor.name === 'Date') return 'Date';
  }
  if (/^(true|false)$/.test(v)) return 'boolean';
  if (/^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(v)) return 'number';
  if (/^-?\d[\d_]*n$/.test(v)) return 'bigint';
  if (/^(['"`]).*\1$/s.test(v) && v.length >= 2 && v.slice(-1) === v[0]) return 'string';
  if (/^\[/.test(v)) return 'array';
  if (/^(async\s+)?function\b/.test(v)) return 'function';
  if (/^(async\s*)?\([^)]*\)\s*=>/.test(v)) return 'function';
  if (/^[A-Za-z_$][\w$]*\s*=>/.test(v)) return 'function';
  // ---- 三元表达式：结果取两支之一，静态不确定 ----
  if (v.includes('?') && v.includes(':')) return null;
  // ---- 以调用结尾：只看最后一次调用是谁 ----
  const lc = lastCallName(v);
  if (lc === 'isArray' || lc === 'Boolean') return 'boolean';
  if (lc === 'Number' || lc === 'parseInt' || lc === 'parseFloat') return 'number';
  if (lc === 'String') return 'string';
  if (lc && BOOL_METHODS.has(lc)) return 'boolean';
  if (lc) return null;              // 其它调用：结果不可知，不判
  // ---- 一元否定（不以调用结尾的情况）----
  if (/^!/.test(v)) return 'boolean';
  // ---- 同层比较：没有外层调用、没有三元，才敢判 ----
  if (topLevelOps(v).size) return 'boolean';
  return null;
}

// 各类型的成员表。
//
// ── 这张表能证明什么、不能证明什么 ──────────────────────────────────
//
// 一开始这是"白名单"：不在表里 = 没有这个方法 = 这行必崩 = critical。
// 实测撞墙（2026-12-11，一个真 Vue 项目）：
//
//   const now = new Date()
//   const day = now.getDay() || 7        ← 报了 critical「这行必抛 TypeError」
//   start.setDate(now.getDate() - day)   ← 同样报了
//
// 而 getDay / setDate 都是 Date 的标准方法，那三行完全正确。
// 原因是表里 Date 只列了 16 个成员（真实有 40 来个），漏了一半以上。
//
// 于是必须区分两类类型：
//
//   原始值（string / number / boolean / bigint）
//     —— 规范里成员是封闭的，而且**原始值挂不上自定义属性**
//        （"abc".foo = 1 在严格模式下直接抛）。所以"不在表里"能推出"不存在"。
//     → 不在表里 = 这行必崩 = critical
//
//   对象（Date / Array / Map / Set / RegExp）
//     —— 两种可能都真实存在：① 表不全（上面就是个例子）② 使用者自己挂了属性
//        （`arr.foo = 1`、`date.myFlag = true` 都是合法 JS）。
//        所以"不在表里"证明不了"不存在"。
//     → 只报 medium，措辞改成"可疑"，并说清"可能是表不全"
//
// 宁可报 medium 让人去看一眼，也不报 critical 让人去改一段没问题的代码。
// 假红比灰坏：灰只说"我不知道"，红会说"这里有问题"。
export const MEMBERS = {
  RegExp: new Set(['test', 'exec', 'source', 'flags', 'lastIndex', 'global', 'ignoreCase',
    'multiline', 'sticky', 'unicode', 'unicodeSets', 'dotAll', 'hasIndices', 'compile',
    'toString']),
  boolean: new Set(['valueOf', 'toString']),
  number: new Set(['toFixed', 'toPrecision', 'toExponential', 'toString', 'valueOf',
    'toLocaleString', 'length']),
  string: new Set(['charAt', 'charCodeAt', 'codePointAt', 'concat', 'endsWith', 'includes',
    'indexOf', 'lastIndexOf', 'localeCompare', 'match', 'matchAll', 'normalize', 'padEnd',
    'padStart', 'repeat', 'replace', 'replaceAll', 'search', 'slice', 'split', 'startsWith',
    'substring', 'substr', 'toLowerCase', 'toUpperCase', 'trim', 'trimStart', 'trimEnd',
    'at', 'length', 'toString', 'valueOf', 'toLocaleLowerCase', 'toLocaleUpperCase',
    'isWellFormed', 'toWellFormed',
    // 规范里还在、但已废弃的 HTML 包装方法。列出来不是为了用，是为了不误报 ——
    // 老代码里真的有 `s.anchor()`。
    'anchor', 'big', 'blink', 'bold', 'fixed', 'fontcolor', 'fontsize', 'italics',
    'link', 'small', 'strike', 'sub', 'sup']),
  array: new Set(['at', 'concat', 'copyWithin', 'entries', 'every', 'fill', 'filter', 'find',
    'findIndex', 'findLast', 'findLastIndex', 'flat', 'flatMap', 'forEach', 'includes',
    'indexOf', 'join', 'keys', 'lastIndexOf', 'map', 'pop', 'push', 'reduce', 'reduceRight',
    'reverse', 'shift', 'slice', 'some', 'sort', 'splice', 'unshift', 'values', 'length',
    'toLocaleString', 'toString',
    // ES2023 起的不可变方法。少列它们会让 `arr.toSorted()` 报成"必崩"。
    'toReversed', 'toSorted', 'toSpliced', 'with']),
  Map: new Set(['get', 'set', 'has', 'delete', 'clear', 'size', 'forEach', 'keys', 'values',
    'entries']),
  Set: new Set(['add', 'has', 'delete', 'clear', 'size', 'forEach', 'keys', 'values', 'entries']),
  Date: new Set(['getTime', 'getFullYear', 'getMonth', 'getDate', 'getDay', 'getHours',
    'getMinutes', 'getSeconds', 'getMilliseconds', 'getTimezoneOffset',
    'getUTCFullYear', 'getUTCMonth', 'getUTCDate', 'getUTCDay', 'getUTCHours',
    'getUTCMinutes', 'getUTCSeconds', 'getUTCMilliseconds',
    'setTime', 'setFullYear', 'setMonth', 'setDate', 'setHours', 'setMinutes',
    'setSeconds', 'setMilliseconds',
    'setUTCFullYear', 'setUTCMonth', 'setUTCDate', 'setUTCHours', 'setUTCMinutes',
    'setUTCSeconds', 'setUTCMilliseconds',
    'toISOString', 'toJSON', 'toDateString', 'toTimeString', 'toUTCString',
    'toLocaleString', 'toLocaleDateString', 'toLocaleTimeString',
    'toString', 'valueOf']),
  bigint: new Set(['toString', 'valueOf', 'toLocaleString']),
};

// 哪些类型的成员表是"封闭"的 —— 即"不在表里"可以推出"不存在"。
//
// 只有原始值在这一类，理由见上面 MEMBERS 的注释：原始值挂不上自定义属性。
// 不在这张表里的类型（Date/array/Map/Set/RegExp）只能报 medium。
export const CLOSED_TYPES = new Set(['string', 'number', 'boolean', 'bigint']);

// 中文类型名，报告里好读
export const TYPE_CN = {
  RegExp: '正则', boolean: '布尔', number: '数字', string: '字符串',
  array: '数组', Map: 'Map', Set: 'Set', Date: '日期', function: '函数', bigint: 'BigInt',
};
