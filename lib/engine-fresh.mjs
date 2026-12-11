// engine/ 副本的新鲜度检查。
//
// 为什么要有：engine/ 是 shipcheck 的副本，两边各自演进。
// 实测代价（2026-12-11）：源仓库已支持 HTML 内嵌脚本，副本还停在两天前，
// 于是拿一个单文件 H5 项目跑体检 —— 一个文件都收不到，五个域全判"结果为空"，
// 最后给出"不能上"。**报告上像项目有问题，实际是副本落后。**
//
// 这类错误的可怕之处：它不报错、不崩溃、结论看起来煞有介事。
// 和这个工具要抓的"静默失效"是同一种病，只不过病灶在自己身上。
//
// 所以这里不做事后取证，做启动时自检：落后就明说，让人在跑之前就知道。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
// MANIFEST 跟着 root 走，不能写死 —— 写死的话这个函数就只能对真实仓库判，
// 测不了。"测不了的自检"等于没有自检：它永远返回 ok，而你也永远不知道。
const manifestOf = (root) => path.join(root, 'engine', 'VENDOR.json');

const sha = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex').slice(0, 16);

// 返回 { state, detail }：
//   ok        副本与清单一致，源也没往前走
//   stale     源比副本新（明确的落后，跑出来的结论可能不可信）
//   diverged  **副本被本地改过**，清单记录的还是改之前的样子
//   unknown   没有清单或找不到源，无法判断（不阻断，但要说明）
//
// ── 为什么必须两边都查（2026-12-11 补）──────────────────────────────
//
// 原来只查"源有没有变"：拿源的当前哈希，和清单里记的源哈希比。这条路永远
// 发现不了**副本被改过** —— 因为清单记的是源，副本根本没人看。
// 实测后果（同一天）：副本里 5 个文件被本地改过（含 lib/external.mjs 整篇重写、
// 1124 行差异），启动照样打印"副本与源一致（11 个文件，同步于 06:33）"，
// `vendor-engine.mjs --check` 也退出 0。
//
// 而这一行绿字后面跟着的是一个真陷阱：照文档跑 `node bin/vendor-engine.mjs`
// 会用落后的源**把这 5 个文件覆盖回去**，包括今天修的 scan.mjs 正则误判
// （那一条会让正确的脚本被判 critical）、silent-promise 的可见性判据。
// 一句话：**自检说"一致"，而它给出的补救命令会毁掉当前正确的版本。**
//
// 这就是这个工具专门在抓的病 —— 报告上写着"没事"，实际有事 —— 只不过病灶在自己身上。
//
// 所以清单里现在记两份哈希：
//   files   同步那一刻**源**的样子
//   copies  同步那一刻**副本**的样子
// 副本 ≠ copies → 本地改过；源 ≠ files → 源往前走了。两者可以同时成立。
export function engineFreshness(rootDir = ROOT) {
  let man;
  try { man = JSON.parse(fs.readFileSync(manifestOf(rootDir), 'utf8')); }
  catch { return { state: 'unknown', detail: 'engine/ 没有同步清单，无法确认副本来自哪一版' }; }

  const recorded = man.files || {};
  const copies = man.copies || recorded;   // 老清单没有 copies，退回用 files（等价于"副本没被改过"）

  // ① 副本自己有没有被改过 / 缺文件
  const localEdits = [];
  const missing = [];
  for (const rel of Object.keys(recorded)) {
    const p = path.join(rootDir, 'engine', rel);
    if (!fs.existsSync(p)) { missing.push(rel); continue; }
    if (sha(p) !== copies[rel]) localEdits.push(rel);
  }

  // ② 源有没有往前走
  const src = man.source;
  const behind = [];
  if (!src || !fs.existsSync(path.join(src, 'lib', 'engine.mjs'))) {
    if (!localEdits.length && !missing.length) {
      return { state: 'unknown', detail: `副本记录来自 ${src || '(未记录)'}，但那个路径现在不存在，无法比对` };
    }
  } else {
    for (const [rel, hash] of Object.entries(recorded)) {
      const p = path.join(src, rel);
      if (!fs.existsSync(p)) { behind.push(`${rel}（源里已删除）`); continue; }
      if (sha(p) !== hash) behind.push(rel);
    }
    const rulesDir = path.join(src, 'rules');
    if (fs.existsSync(rulesDir)) {
      for (const f of fs.readdirSync(rulesDir).filter(x => x.endsWith('.mjs'))) {
        const rel = `rules/${f}`;
        if (!(rel in recorded)) behind.push(`${rel}（源里新增）`);
      }
    }
  }

  // 本地改过优先报 —— 它比"源变新了"危险得多：源变新只是落后，
  // 本地改过则意味着"照文档同步一次就丢东西"。
  if (localEdits.length || missing.length) {
    const bits = [];
    if (localEdits.length) bits.push(`副本被本地改过 ${localEdits.length} 个文件（${localEdits.slice(0, 4).join(', ')}${localEdits.length > 4 ? ' 等' : ''}）`);
    if (missing.length) bits.push(`副本缺 ${missing.length} 个文件（${missing.slice(0, 3).join(', ')}）`);
    return { state: 'diverged', detail: bits.join('；'), localEdits, missing };
  }

  if (behind.length) {
    return { state: 'stale', detail: `副本落后于源：${behind.slice(0, 6).join(', ')}${behind.length > 6 ? ` 等 ${behind.length} 处` : ''}` };
  }

  const accepted = (man.localEdits || []).length;
  const tail = accepted ? `，含 ${accepted} 处已接受的本地改动` : '';
  return { state: 'ok', detail: `副本与清单一致（${man.fileCount} 个文件，同步于 ${man.vendoredAt.slice(0, 16).replace('T', ' ')}${tail}）` };
}

// 启动时打印一行。不抛异常 —— 落后不该让人连工具都打不开，
// 但必须让人在跑之前看见这句话。
export function reportEngineFreshness(log) {
  const r = engineFreshness();
  if (r.state === 'ok') {
    log?.(`  engine   ${r.detail}`);
  } else if (r.state === 'stale') {
    log?.(`  ! engine ${r.detail}`);
    log?.('           同步：node bin/vendor-engine.mjs');
    log?.('           不同步也能跑，但结论可能基于旧规则 —— 尤其新规则一条都不会生效。');
  } else if (r.state === 'diverged') {
    // 这一档不能只提示"去同步"。因为它的补救动作恰恰是危险的：
    // 同步会用源覆盖副本，把本地这些改动一起冲掉。
    log?.(`  ! engine ${r.detail}`);
    log?.('           注意：现在跑 node bin/vendor-engine.mjs 会用源覆盖这些改动。');
    log?.('           如果这些改动是要保留的：node bin/vendor-engine.mjs --accept');
    log?.('           （把当前副本记为新的基准，不覆盖任何文件）');
  } else {
    log?.(`  · engine ${r.detail}`);
  }
  return r.state;
}
