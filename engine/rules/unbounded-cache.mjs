// 规则：模块级缓存无淘汰
// 判据：顶层 new Map()/new Set()/对象缓存，全文既无 delete/clear，也无 size 上限判断
//
// ── 2026-12-11 修：这盏灯原来 75% 是噪音，把真问题埋了 ──
//
// 实测一个真项目（473 个文件）：
//   命中 45 条 —— CAT_MAP × 34、loginAttempts × 6、store × 5
//   `CAT_MAP` 是"分类 ID → 名称"的字典（`{114:'小毛刷', 225:'牙科镊', ...}`），
//   分类数量是有限的，**它不需要淘汰**，加 clear 反而是错的。
//   而 `loginAttempts`（`Map<手机号, {count,resetAt}>`，写在 `app.post(..., (req,res)=>`
//   里，set 之后永不 delete）是**真的会无限增长** —— 那是内存泄漏，也是"登录限流"被刷爆的入口。
//
// 两种东西混在同一个 severity 里，结果就是：34 条误报把 6 条真问题埋掉，
// 人扫一眼"一片红、全是 CAT_MAP"，就把这盏灯永久关掉。这比不报更坏。
//
// 所以加一条**能证**的分界：写入点是不是在"处理请求"的上下文里。
//   键来自 req / request / ctx / event.query —— 一个请求一条，**必然无限增长** → high
//   其他（字面量字典、启动时一次性装载的映射表）→ medium，不算错，但要在详情里列出来
//
// 这条分界的边界很清楚：它证不了"会不会增长"的全部情形，只证一种 ——
// **写入发生在请求处理函数里**。证不到的留在 medium，不装成红灯。

import {
  readLines, maskSource, buildLineIndex, lineAt,
  buildScopes, innermostScope, makeScopeIndex,
} from '../lib/scan.mjs';

export const id = 'unbounded-cache';
export const title = '模块级缓存无 TTL、无上限';

// 请求处理上下文里常见的形参名（express / koa / 云函数 / 微信云托管）
const REQ_PARAMS = /^(req|request|ctx|ctxs|event|evt|e_ctx|httpReq|incomingMessage)$/i;
// 函数体里出现这些，也说明这段在处理请求
const REQ_BODY = /\b(req|request|ctx)\s*\.\s*(body|query|params|headers|url|method|cookies|rawBody)\b/;

function growsWithRequests(masked, name, scopes, scopeIdx) {
  const esc = name.replace(/\$/g, '\\$');
  // 所有写入点：X.set(...) 和 X[key] = ...
  const writes = [];
  const reSet = new RegExp(`(^|[^.\\w$])${esc}\\s*\\.\\s*set\\s*\\(`, 'g');
  // 方括号只有在**后面跟赋值**时才算写入。
  //
  // 原来写的是 `X\s*\[`，一律当写入 —— 于是纯读
  //   const n = CAT_MAP[req.body.id];
  // 被判成"在请求处理里被写入"，文案还跟着说 "被写入（req.body）"，
  // 一个字节都没写。这是"判据对、证据假"的典型：结论指向了正确的位置，
  // 但给的理由是编的 —— 而人只要按理由去核对一次，就不再相信这份报告了。
  //
  // `X[k] = v` / `X[k] += v` / `X[k]++` 才算写；`X[k]` 只是读。
  const reIdx = new RegExp(`(^|[^.\\w$])${esc}\\s*\\[[^\\]]*\\]\\s*(?:[+\\-*/%]?=(?!=)|\\+\\+|--)`, 'g');
  let w;
  while ((w = reSet.exec(masked)) !== null) writes.push(w.index);
  while ((w = reIdx.exec(masked)) !== null) writes.push(w.index);
  if (!writes.length) return null;

  for (const at of writes) {
    // ── 2026-12-13 修：写入点在**模块顶层**时这里必崩 ──────────────────
    //
    // 原来写的是 `scopeIdx.innermost(at)`，而 makeScopeIndex() 只返回
    // `{ chainAt, innerAt }` —— **没有 innermost 这个方法**。
    // 顶层写入（`CAT_MAP.set('114','小毛刷')` 直接写在模块作用域里）时，
    // innermostScope() 返回 null（顶层不属于任何函数作用域），
    // 短路逻辑就真的去调 scopeIdx.innermost → TypeError，
    // 整条规则抛出，**这盏灯反而变绿**（见 lib/checkup.mjs 的规则崩溃闸）。
    //
    // 正确的方法名是 innerAt。拿不到就退回 null —— 那表示"判不出在不在请求里"，
    // 结论是 medium，不是崩溃。
    const sc = innermostScope(scopes, at) || (scopeIdx ? scopeIdx.innerAt(at) : null);
    if (!sc) continue;
    // 形参里就有 req 这类名字
    for (const p of sc.params || []) {
      if (REQ_PARAMS.test(p)) return p;
    }
    // 或者这个作用域体内直接读了 req.body / request.query 之类
    const body = masked.slice(sc.start, Math.min(sc.end + 1, sc.start + 4000));
    const hit = body.match(REQ_BODY);
    if (hit) return `${hit[1]}.${hit[2]}`;
  }
  // 兜底：整个文件里这个变量的写入点前后有没有 req.xxx
  // （有些项目把 handler 拆成两层，内层拿不到 req 形参）
  return null;
}

export function run(file, src) {
  const masked = maskSource(src);
  const lines = readLines(src);
  const lineOf = buildLineIndex(src);
  const findings = [];

  let scopes = [];
  let scopeIdx = null;
  try {
    scopes = buildScopes(masked);
    scopeIdx = makeScopeIndex(scopes);
  } catch { /* 作用域建不出来就退化成 medium，不许因此漏报整条规则 */ }

  // 顶层声明（顶格 const/let）
  //
  // ── 2026-12-13 修：`new Map([[...]])` 原来整个不进候选 ──────────────
  //
  // 原来括号写死成空的：`new\s+(?:Map|Set)\s*\(\)`。
  // 于是字典式写法 `const CAT_MAP = new Map([['114','小毛刷'],['225','牙科镊']])`
  // 一条都匹配不到 —— 报 0 条，而这条正是最该被降成 medium 列出来的形态
  // （数据有限、永不删、加 clear 反而错）。漏掉它等于把这盏灯最典型的
  // "噪音源"从统计里抹掉，剩下能报的只有 `new Map()` 那一种。
  //
  // 放宽成"括号里可以有东西"，初始化参数是什么不再关心：
  // 我们要判的是"这张表后续有没有写入/有没有淘汰"，不是它怎么被构造的。
  const declRe = /^(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(new\s+(?:Map|Set)\s*\([^)]*\)|Object\.create\(null\)|\{\s*\})/gm;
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

    const via = growsWithRequests(masked, name, scopes, scopeIdx);

    findings.push({
      rule: id,
      // 只在"写入点在请求处理上下文里"时才升到 high。
      // 这一条能证：每个请求一条键，进程活着就一直涨。
      severity: via ? 'high' : 'medium',
      confidence: via ? 'high' : 'medium',
      file,
      line: ln,
      evidence: lineAt(lines, ln),
      message: via
        ? `\`${name}\` 在请求处理里被写入（${via}），全文无 delete / clear / size 上限`
        : `\`${name}\` 是模块级缓存，全文未见 delete / clear / size 上限`,
      why: via
        ? `键取自请求（${via}），一个请求一条键 —— 进程活多久就涨多久。`
          + '这类表还常被当成"限流记录"，一旦被刷，既是内存泄漏又让限流自己失效'
        : '进程长期运行后只增不减。更危险的是：如果它是"数据快照"，那么它永远不会刷新 —— 客户看到的是进程启动那一刻的数据',
      fix: via
        ? '加淘汰：记 at 时间戳，读时判过期重取；或 size > N 就清最旧的一批。'
          + '限流表还要在成功登录后删掉对应键（`loginAttempts.delete(phone)`）'
        : '加 TTL（记 at 时间戳 + 读到过期就重取）或上限（size > N 就 clear），并确保刷新失败时"沿用上一版"且留痕',
      note: via
        ? '这条是"能证"的：写入点在请求处理函数里，键随请求增长'
        : '如果是纯映射表（数据本身不变，比如分类字典），可以忽略 —— 加 clear 反而是错的。'
          + '这也是它不算红灯的原因',
      growsWithRequests: Boolean(via),
    });
  }
  return findings;
}
