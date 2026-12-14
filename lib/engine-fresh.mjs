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

// 返回 { state, detail, ... }：
//   ok        源、副本、基准三者一致
//   rebase    源和副本内容一致，但**基准过期了**（只需刷新清单，不要动文件）
//   diverged  **副本被本地改过**（清单记的副本和现在不一样）
//   stale     **源比副本新**（真的该同步了）
//   nosource  清单里写了源，但源不在本机 —— 只核了副本自身，没比对
//   unknown   没有清单，无法判断（不阻断，但要说明）
//
// ── 为什么必须两边都查（2026-12-11 补）──────────────────────────────
//
// 第一版只查"源有没有变"：拿源的当前哈希，和清单里记的源哈希比。这条路永远
// 发现不了**副本被改过** —— 因为清单记的是源，副本根本没人看。
// 实测后果（同一天）：副本里 5 个文件被本地改过（含 lib/external.mjs 整篇重写、
// 1124 行差异），启动照样打印"副本与源一致（11 个文件，同步于 06:33）"，
// vendor-engine.mjs --check 也退出 0。
//
// 第二版加查副本，但仍然拿**清单里的历史值**做基准，于是撞上另一种误报：
// 4 个文件已经反向回填（副本 → 源），两边内容**完全一样**，而清单里的 files 还是
// 回填前的源哈希 → 报"副本落后于源，请同步"。照它说的同步一次，就会把
// external.mjs 这个有意分叉覆盖回去。
//
// 所以第三版（现在这版）：**比实时的源和副本，不比清单里的历史值。**
// 清单只用来回答"基准之后谁动过"，不用来回答"现在要不要动作"。
// 前者是"谁动的手"，后者是"结论对不对" —— 混在一起就会误报。
export function engineFreshness(rootDir = ROOT) {
  let man;
  try { man = JSON.parse(fs.readFileSync(manifestOf(rootDir), 'utf8')); }
  catch { return { state: 'unknown', detail: 'engine/ 没有同步清单，无法确认副本来自哪一版' }; }

  const recorded = man.files || {};
  const copies = man.copies || recorded;
  // 声明的分叉：这些文件**允许**源和副本不同，同步时不碰它们。
  // 用显式字段而不是"files ≠ copies 就推断是分叉" —— 后者会把"同步了一半"
  // 也当成合法分叉，那就永远发现不了半截状态。
  const forked = new Set(man.forked || []);

  const rels = [...new Set([...Object.keys(recorded), ...Object.keys(copies)])];

  // 清单里的 source 可能写成相对路径。
  //
  // 为什么不让它写绝对路径：这是个公开仓库，绝对路径会连用户名和目录结构一起写进去，
  // 别人 clone 下来那条 source 永远指不到东西（那是我的机器，不是他的）。
  // 相对路径按"仓库根"解析，换台机器也对。
  const srcRoot = man.source
    ? (path.isAbsolute(man.source) ? man.source : path.resolve(rootDir, man.source))
    : null;
  const srcOk = srcRoot && fs.existsSync(path.join(srcRoot, 'lib', 'engine.mjs'));

  // 源不在本机 —— 这是**公开仓库 clone 下来的默认情况**（`../shipcheck` 是别人的私仓）。
  //
  // 这里踩过一次，而且是最丢人的那种：源目录不存在时，下面每个文件都拿不到 srcNow，
  // 于是 srcNewer / mismatched 全是空数组，一路顺畅地走到最后
  // `return { state:'ok', detail:'副本与源一致：11 个文件…' }`。
  // 一次比对都没发生，却打印"与源一致"。用户读到这句话，会认为引擎被核过。
  // 它连源都没看见。
  //
  // 所以"源不在"必须是一个独立状态，不能落进 ok。
  const srcMissing = !!man.source && !srcOk;

  const localEdits = [];   // 副本在基准之后被改过
  const missing = [];      // 副本缺文件
  const srcNewer = [];     // 源在基准之后变了
  const mismatched = [];   // 源 ≠ 副本，且没声明为分叉

  for (const rel of rels) {
    const copyPath = path.join(rootDir, 'engine', rel);
    const srcPath = srcOk ? path.join(srcRoot, rel) : null;

    const copyNow = fs.existsSync(copyPath) ? sha(copyPath) : null;
    const srcNow = srcPath && fs.existsSync(srcPath) ? sha(srcPath) : null;

    if (!copyNow) { missing.push(rel); continue; }
    if (copies[rel] && copyNow !== copies[rel]) localEdits.push(rel);
    if (srcNow && recorded[rel] && srcNow !== recorded[rel]) srcNewer.push(rel);
    if (srcNow && srcNow !== copyNow && !forked.has(rel)) mismatched.push(rel);
  }

  // 优先级按"后果有多远"排：缺文件最硬，其次是副本被改（可能已经跑歪了），
  // 再是两边不一致，最后才是基准过期。
  if (missing.length) {
    return { state: 'diverged', detail: `副本缺 ${missing.length} 个文件（${missing.slice(0, 3).join(', ')}）`, missing };
  }

  // 源不在本机：能说的只有"副本自身齐不齐、有没有被改过"，不能说"与源一致"。
  // 放在 missing 之后、mismatched 之前 —— 缺文件是硬错，先报；
  // 而没有源的时候 mismatched 恒为空，后面几档的判断都不成立。
  if (srcMissing) {
    const bits = [`副本 ${rels.length} 个文件齐全`];
    if (localEdits.length) {
      bits.push(`其中 ${localEdits.length} 个在基准之后被改过（${localEdits.slice(0, 3).join(', ')}${localEdits.length > 3 ? ' 等' : ''}）`);
    }
    return {
      state: 'nosource',
      detail: `源仓库不在本机（清单里写的是 ${man.source}），没做过"源↔副本"比对；${bits.join('，')}`,
      localEdits,
    };
  }
  // 顺序很重要：**先问两边是否一致，再问基准是否过期**。
  //
  // 反过来的后果（真踩过，2026-12-11）：把源和副本改成同一份内容（反向回填之后
  // 又手动 cp 了一次），清单里的 copies 还是旧的 → 判"副本被本地改过，别直接同步"，
  // 而两边其实一个字节都不差，正确动作是"只刷基准、别动文件"。
  // localEdits 回答的是"谁动过手"，mismatched 回答的是"结论受不受影响"。
  // 后者才是要不要动作的依据。
  if (mismatched.length) {
    // 这一档必须说清方向，否则人只会照着"同步"两个字动手，
    // 而方向可能是反的（副本更新 → 该回填，不该同步）。
    return {
      state: 'stale',
      detail: `源和副本不一致 ${mismatched.length} 个文件（${mismatched.slice(0, 4).join(', ')}${mismatched.length > 4 ? ' 等' : ''}）`,
      mismatched,
      srcNewer,
    };
  }
  // 到这里源和副本内容一致。剩下的问题是"基准过期没有"——这不需要动任何文件。
  // 副本也可能在基准之后被改过（改成了和源一样的内容），一并说清，
  // 因为它同样只说明"基准旧了"，不说明"有分歧"。
  if (srcNewer.length || localEdits.length) {
    const bits = [];
    if (srcNewer.length) bits.push(`源那边 ${srcNewer.length} 个文件`);
    if (localEdits.length) bits.push(`副本那边 ${localEdits.length} 个文件`);
    return {
      state: 'rebase',
      detail: `两边内容已经一致，只是基准过期（${bits.join('、')}在基准之后动过）`,
      srcNewer,
      localEdits,
    };
  }

  const when = String(man.vendoredAt || '').slice(0, 16).replace('T', ' ');
  const fk = forked.size ? `；声明分叉 ${forked.size} 处：${[...forked].join(', ')}` : '';
  return {
    state: 'ok',
    // 这一句要能独立读懂：文件数、基准时间、有没有分叉，一次说完。
    // 不留给调用方再拼一段 —— 拼过一次就出现"（…（…））"那种括号套括号。
    detail: `副本与源一致：${man.fileCount} 个文件，基准 ${when}${fk}`,
    forked: [...forked],
  };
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
