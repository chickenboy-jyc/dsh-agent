// 规则：外部调用后没有结果校验
// 只查"存在性校验"（会不会崩），不查"语义正确性"（结果对不对）
// —— 后者静态查不出来，只能靠埋点+回归
//
// 这条曾经被我用来得出"134 个 db 调用只有 18 个有校验"的结论，是错的：
// 手工核对 5 条里有 3 条其实有校验，只是写在调用后第 4–6 行，窗口没抓到。
// 所以这里的窗口按"整条语句 + 后续 10 行"取，并且用真实行偏移，
// 不用 split 重新拼长度（CRLF 会错位）。

import { readLines, maskSource, buildLineIndex, lineStarts, lineAt } from '../lib/scan.mjs';

export const id = 'no-guard';
export const title = '外部调用后没有结果校验';

const CALL_RE = /\b(?:await\s+)?(db\.query|db\.get|db\.all|db\.run|pool\.query|fetch|axios\.\w+|callYouBang\w*|request)\s*\(/g;

// 校验特征：出现任一即认为有校验
// 这里必须覆盖这个代码库真实在用的写法，否则报出来的全是"明明校验了"的声音。
// `(cfgRows && cfgRows[0]) || null` 是最高频的一种，一开始漏了它，11 条里 5 条是假阳性。
const GUARD_RE = new RegExp([
  /\|\|\s*\[\s*\]/.source,
  /\?\?\s*\[\s*\]/.source,
  /\|\|\s*\{\s*\}/.source,
  /\.length\b/.source,
  /Array\.isArray/.source,
  /if\s*\(\s*!/.source,
  /if\s*\(\s*[\w.$]+\s*&&/.source,
  /&&\s*[\w.$]+\s*(\[|\.)/.source,      // x && x[0] / x && x.length
  /\|\|\s*null/.source,
  /\?\./.source,
  /Number\(/.source,
  /String\(/.source,
  // `resp.ok` / `r.status` —— fetch 校验的第一标准写法，一开始漏了这两种，
  // 实测把 `const resp = await fetch(...)` 后紧跟 `if (resp.ok) return` 的代码
  // 报成"未见结果校验"，24 条里就有一条是这种，而它恰恰是全项目校验得最规矩的地方。
  // 窗口只有 10 行，出现 .ok / .status 基本就是拿来判的，不必再区分接收者。
  /\.\s*ok\b/.source,
  /\.\s*status\b/.source,
].join('|'));

// 写语句没有"结果"可校验，判它没意义
const WRITE_SQL_RE = /^\s*`?\s*['"`]?\s*(insert|update|delete|replace|set|begin|commit)/i;

export function run(file, src, opts = {}) {
  const window = opts.window || 10;
  const masked = maskSource(src);
  const lines = readLines(src);
  const lineOf = buildLineIndex(src);
  const starts = lineStarts(src);
  const findings = [];
  const seen = new Set();

  let m;
  while ((m = CALL_RE.exec(masked)) !== null) {
    const ln = lineOf(m.index);
    if (seen.has(ln)) continue;
    seen.add(ln);

    // 调用后紧跟的 SQL 是写操作 → 跳过
    const afterCall = src.slice(m.index, m.index + 240);
    if (m[1].endsWith('query') || m[1].endsWith('run')) {
      const eq = afterCall.indexOf('(');
      const sqlHead = afterCall.slice(eq + 1, eq + 80);
      if (WRITE_SQL_RE.test(sqlHead)) continue;
    }

    const from = starts[ln - 1];

    // 窗口按"有效代码行"数，不按物理行。
    //
    // 实测（扫自己时抓到）：bin/server.mjs:309 的 fetch 后面明明有完整校验
    // （if (r.status !== 200) / r.json().catch() / body && Array.isArray(body.runs)），
    // 但因为中间隔了 4 行"为什么这么写"的注释，校验被推到第 11 行，刚好出窗口，
    // 于是报了个假阳性 —— 而这条提示会占掉"发现问题"的一个名额。
    //
    // 注释和空行不占窗口是对的：人读代码找校验时，眼睛会跳过注释；
    // 工具按物理行数就等于把注释当成"没有校验",越是解释得清楚的代码越容易被误报。
    // 这个提示本身是给"人肉巡检清单"用的，假阳性会直接让它作废。
    const liveLine = (lineNo) => {
      const s = starts[lineNo - 1];
      const e = lineNo < lines.length ? starts[lineNo] : src.length;
      return masked.slice(s, e).trim().length > 0;
    };

    let counted = 0;
    let endLine = ln;
    while (endLine < lines.length && counted < window) {
      endLine += 1;
      if (liveLine(endLine)) counted += 1;
    }
    const to = endLine < lines.length ? starts[endLine] : src.length;

    if (GUARD_RE.test(masked.slice(from, to))) continue;

    findings.push({
      rule: id,
      severity: 'low',        // 启发式，不进"能不能上线"的判断，只做人工巡检清单
      confidence: 'low',
      file,
      line: ln,
      evidence: lineAt(lines, ln),
      message: `\`${m[1]}\` 调用后 ${window} 行有效代码内未见结果校验`,
      why: '返回值可能为空/非数组/字段缺失。若后续直接取 [0] 或 .map，会抛异常或产出空答案',
      fix: '接住返回值后立刻归一：`const rows = r || []`，再判断 rows.length',
      note: '这条是启发式，窗口外可能已校验 —— 逐条人工确认后再改',
    });
  }
  return findings;
}
