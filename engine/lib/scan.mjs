// 轻量源码扫描工具：零依赖，只做三件事
// 1) 屏蔽注释与字符串内容，但保持长度和换行 → 行号列号完全对齐
// 2) 括号配对找块
// 3) 逐行索引

export function readLines(text) {
  return text.split(/\r?\n/);
}

// 屏蔽注释与字符串内容，保持字符数不变（换行也保留）
// 目的：在净化文本上做模式匹配，不会被注释里的 .test( 或字符串里的括号误导
export function maskSource(src) {
  const out = src.split('');
  const n = src.length;
  let i = 0;
  const blank = (from, to) => { for (let k = from; k < to; k++) if (out[k] !== '\n') out[k] = ' '; };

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
  return out.join('');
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
  const exprArrows = [
    /(?:async\s*)?\(([^)]*)\)\s*=>/g,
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

// 返回值一定是布尔的常见方法
const BOOL_METHODS = new Set([
  'test', 'isArray', 'includes', 'startsWith', 'endsWith', 'some', 'every',
  'hasOwnProperty', 'has', 'isFinite', 'isNaN', 'isInteger', 'isSafeInteger',
]);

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

// 判断一个声明右侧表达式属于哪种确定的字面量类型
// 只在"确定"时返回类型，不确定返回 null —— 这是控制假阳性的关键
// 注意：这里必须能认出 `.test(...)` 这类"看起来像正则其实是布尔"的写法，
// 否则 `const _isSale7 = /x/.test(q)` 会被判成未知类型，线上那个 TypeError 就漏了
export function literalType(rhs) {
  const v = rhs.trim();
  if (!v) return null;
  // ---- 直接量：确定 ----
  if (/^\/[^\/\n]*\/[gimsuy]*$/.test(v)) return 'RegExp';
  if (/^new\s+RegExp\s*\(/.test(v)) return 'RegExp';
  if (/^(true|false)$/.test(v)) return 'boolean';
  if (/^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(v)) return 'number';
  if (/^-?\d[\d_]*n$/.test(v)) return 'bigint';
  if (/^(['"`]).*\1$/s.test(v) && v.length >= 2 && v.slice(-1) === v[0]) return 'string';
  if (/^\[/.test(v)) return 'array';
  if (/^new\s+Map\s*\(/.test(v)) return 'Map';
  if (/^new\s+Set\s*\(/.test(v)) return 'Set';
  if (/^new\s+Date\s*\(/.test(v)) return 'Date';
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

export const MEMBERS = {
  RegExp: new Set(['test', 'exec', 'source', 'flags', 'lastIndex', 'global', 'ignoreCase',
    'multiline', 'sticky', 'unicode', 'dotAll', 'hasIndices', 'toString']),
  boolean: new Set(['valueOf', 'toString']),
  number: new Set(['toFixed', 'toPrecision', 'toExponential', 'toString', 'valueOf',
    'toLocaleString', 'length']),
  string: new Set(['charAt', 'charCodeAt', 'codePointAt', 'concat', 'endsWith', 'includes',
    'indexOf', 'lastIndexOf', 'localeCompare', 'match', 'matchAll', 'normalize', 'padEnd',
    'padStart', 'repeat', 'replace', 'replaceAll', 'search', 'slice', 'split', 'startsWith',
    'substring', 'substr', 'toLowerCase', 'toUpperCase', 'trim', 'trimStart', 'trimEnd',
    'at', 'length', 'toString', 'valueOf', 'toLocaleLowerCase', 'toLocaleUpperCase', 'isWellFormed']),
  array: new Set(['at', 'concat', 'copyWithin', 'entries', 'every', 'fill', 'filter', 'find',
    'findIndex', 'findLast', 'findLastIndex', 'flat', 'flatMap', 'forEach', 'includes',
    'indexOf', 'join', 'keys', 'lastIndexOf', 'map', 'pop', 'push', 'reduce', 'reduceRight',
    'reverse', 'shift', 'slice', 'some', 'sort', 'splice', 'unshift', 'values', 'length',
    'toString']),
  Map: new Set(['get', 'set', 'has', 'delete', 'clear', 'size', 'forEach', 'keys', 'values',
    'entries']),
  Set: new Set(['add', 'has', 'delete', 'clear', 'size', 'forEach', 'keys', 'values', 'entries']),
  Date: new Set(['getTime', 'getFullYear', 'getMonth', 'getDate', 'getHours', 'getMinutes',
    'getSeconds', 'getMilliseconds', 'toISOString', 'toJSON', 'setTime', 'valueOf',
    'toLocaleString', 'toLocaleDateString', 'toDateString']),
  bigint: new Set(['toString', 'valueOf', 'toLocaleString']),
};

// 中文类型名，报告里好读
export const TYPE_CN = {
  RegExp: '正则', boolean: '布尔', number: '数字', string: '字符串',
  array: '数组', Map: 'Map', Set: 'Set', Date: '日期', function: '函数', bigint: 'BigInt',
};
