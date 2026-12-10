// 规则：模块级缓存无淘汰
// 判据：顶层 new Map()/new Set()/对象缓存，全文既无 delete/clear，也无 size 上限判断

import { readLines, maskSource, buildLineIndex, lineAt } from '../lib/scan.mjs';

export const id = 'unbounded-cache';
export const title = '模块级缓存无 TTL、无上限';

export function run(file, src) {
  const masked = maskSource(src);
  const lines = readLines(src);
  const lineOf = buildLineIndex(src);
  const findings = [];

  // 顶层声明（顶格 const/let）
  const declRe = /^(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(new\s+(?:Map|Set)\s*\(\)|Object\.create\(null\)|\{\s*\})/gm;
  let m;
  while ((m = declRe.exec(masked)) !== null) {
    const name = m[1];
    const ln = lineOf(m.index);
    const esc = name.replace(/\$/g, '\\$');

    const hasDelete = new RegExp(`(^|[^.\\w$])${esc}\\.delete\\s*\\(`).test(masked);
    const hasClear = new RegExp(`(^|[^.\\w$])${esc}\\.clear\\s*\\(`).test(masked);
    const hasSizeCap = new RegExp(`${esc}\\.size\\s*>`).test(masked);
    const hasKeyCount = new RegExp(`Object\\.keys\\(\\s*${esc}\\s*\\)\\.length`).test(masked);

    if (hasDelete || hasClear || hasSizeCap || hasKeyCount) continue;

    // 是否像缓存（名字里带 Cache/Map/Idx/ByName 之类）
    const cacheish = /cache|map|idx|name|byid|bypid|store|pool|tmp|temp/i.test(name);
    if (!cacheish) continue;

    findings.push({
      rule: id,
      severity: 'medium',
      confidence: 'medium',
      file,
      line: ln,
      evidence: lineAt(lines, ln),
      message: `\`${name}\` 是模块级缓存，全文未见 delete / clear / size 上限`,
      why: '进程长期运行后只增不减。更危险的是：如果它是"数据快照"，那么它永远不会刷新 —— 客户看到的是进程启动那一刻的数据',
      fix: '加 TTL（记 at 时间戳 + 读到过期就重取）或上限（size > N 就 clear），并确保刷新失败时"沿用上一版"且留痕',
      note: '如果是纯映射表（数据本身不变），可以忽略；判断标准是底层数据会不会变',
    });
  }
  return findings;
}
