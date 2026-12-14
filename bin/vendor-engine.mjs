// 把源仓库的扫描引擎同步进 engine/。
//
// 为什么需要脚本，而不是手动 cp：
//   engine/ 是 shipcheck 的副本，两边会各自演进。手动 cp 的问题是
//   **没人知道副本是哪一版**，于是出现这次的事：
//   源仓库已经支持 HTML 内嵌脚本（12-11），副本还停在 12-10 的版本，
//   于是拿一个单文件 H5 项目跑体检 —— 一个文件都收不到，五个域全判"结果为空"，
//   最后给出"不能上"。报告上看起来像项目有问题，实际是副本落后了两天。
//
//   这是"复制一份就再也不会同步"的典型代价。所以同步必须留下痕迹：
//   记录来源路径、时间、每个文件的哈希，才能事后回答"当时用的是哪一版"。
//
// ── 两个方向都要能走（2026-12-11 补）────────────────────────────────
//
// 第一版假设同步是单向的（源 → 副本）。实际发生过反向：在副本里修好的
// 通用判据（正则误判、静默 promise 可见性）需要**回填**到源仓库，
// 否则源仓库那几条断言跑在旧规则上、独立 CLI 的用户拿到的是旧结论。
//
// 反向回填之后，清单里记的"源的哈希"就过期了，而内容是新的 ——
// 这时候打"副本落后于源，请同步"，照着做会把有意分叉的文件覆盖掉。
// 所以判断改成"比实时的源和副本"，清单只用来回答"基准之后谁动过"。
// 判据只有一份：lib/engine-fresh.mjs。这个脚本不自己再写一遍。
//
// 用法：
//   node bin/vendor-engine.mjs                      # 源 → 副本
//   node bin/vendor-engine.mjs --check              # 只检查，不改文件（退出码 1 = 需要动作）
//   node bin/vendor-engine.mjs --accept             # 刷新基准，不动任何文件
//   node bin/vendor-engine.mjs --accept --fork lib/external.mjs
//                                                  # 同上，并把 external.mjs 标为有意分叉
//   node bin/vendor-engine.mjs --force              # 副本有本地改动也照样覆盖（危险）
//   SHIPCHECK_ROOT=<路径> node bin/vendor-engine.mjs

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const DEST = path.join(ROOT, 'engine');
const MANIFEST = path.join(DEST, 'VENDOR.json');

// 同步哪些目录、哪些文件。bin 只同步 impact（工具层用到），
// 不带 shipcheck 自己的 CLI —— 那是另一个项目的入口，混进来只会让人困惑。
const PARTS = [
  { dir: 'lib', glob: /\.mjs$/ },
  { dir: 'rules', glob: /\.mjs$/ },
  { dir: 'bin', files: ['impact.mjs'] },
];

function resolveSource() {
  const cands = [
    process.env.SHIPCHECK_ROOT,
    path.join(ROOT, '..', 'shipcheck'),
    path.join(ROOT, 'vendor', 'shipcheck'),
  ].filter(Boolean);
  for (const c of cands) {
    if (fs.existsSync(path.join(c, 'lib', 'engine.mjs'))) return path.resolve(c);
  }
  return null;
}

const sha = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex').slice(0, 16);

function listTargets(src) {
  const out = [];
  for (const part of PARTS) {
    const dir = path.join(src, part.dir);
    if (!fs.existsSync(dir)) continue;
    const names = part.files || fs.readdirSync(dir).filter(f => part.glob.test(f));
    for (const n of names) {
      const p = path.join(dir, n);
      if (fs.existsSync(p) && fs.statSync(p).isFile()) out.push(`${part.dir}/${n}`);
    }
  }
  return out.sort();
}

const src = resolveSource();
// ── --check 没有源是**正常情况**，不是环境错误 ────────────────────
//
// 2026-12-14：CI 三次全红，日志里就两行：
//     找不到源仓库。用 SHIPCHECK_ROOT 指定，例如：
//       SHIPCHECK_ROOT=D:/code/shipcheck node bin/vendor-engine.mjs
// 然后 exit 2。原因是这里在解析 --check **之前**就退出了 ——
// 于是 `lib/engine-fresh.mjs` 里那个专门为"源不在本机"写的 nosource 分支
// 一次都没被走到过。
//
// 这是"数据层能处理，入口层不让它到那一步"：自测里 nosource 那两条
// 一直是 PASS（它直接调 engineFreshness），但真正的 CLI 在更前面就死了。
// 本机永远复现不了 —— 本机有源目录，走的是另一条分支。
//
// 而 exit 2 这个码本身也在说谎：它表示"这台机器上跑不起来"（环境问题），
// 但真相是"没有源可以比对"（公开仓库 clone 下来的默认状态，什么都不用做）。
// 两者处置完全相反。
// 用 process.argv 而不是下面那个 argv 变量：这个判断必须在"找源"之后立刻做，
// 而 argv 的声明在更后面 —— 引用它会撞 TDZ（Cannot access 'argv' before initialization）。
const wantCheck = process.argv.includes('--check');
if (!src && !wantCheck) {
  console.error('找不到源仓库。用 SHIPCHECK_ROOT 指定，例如：');
  console.error('  SHIPCHECK_ROOT=D:/code/shipcheck node bin/vendor-engine.mjs');
  console.error('（--check 例外：没有源也能查副本自身，会报 nosource）');
  process.exit(2);
}

const rels = src ? listTargets(src) : [];
const srcHashes = src ? Object.fromEntries(rels.map(r => [r, sha(path.join(src, r))])) : {};
const curCopies = src ? Object.fromEntries(rels.map(r => {
  const p = path.join(DEST, r);
  return [r, fs.existsSync(p) ? sha(p) : null];
})) : {};

let old = null;
try { old = JSON.parse(fs.readFileSync(MANIFEST, 'utf8')); } catch { /* 第一次同步 */ }
const oldForked = old?.forked || [];
const oldHashes = old?.files || {};
const oldCopies = old?.copies || oldHashes;   // 老清单没有 copies，退回用 files

// 参数
const argv = process.argv.slice(2);
const checkOnly = argv.includes('--check');
const acceptOnly = argv.includes('--accept');
const force = argv.includes('--force');
const forkArgs = [];
const unfork = [];
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--fork') {
    if (!argv[i + 1]) { console.error('--fork 后面要跟文件路径，例如 --fork lib/external.mjs'); process.exit(64); }
    forkArgs.push(argv[i + 1].replace(/\\/g, '/').replace(/^\.?\/?engine\//, ''));
    i++;
  } else if (argv[i] === '--unfork') {
    if (!argv[i + 1]) { console.error('--unfork 后面要跟文件路径'); process.exit(64); }
    unfork.push(argv[i + 1].replace(/\\/g, '/').replace(/^\.?\/?engine\//, ''));
    i++;
  }
}
// 声明分叉：本次 --fork 的 + 清单里已有的（--unfork 可撤销）
const forked = [...new Set([...oldForked, ...forkArgs])].filter(r => !unfork.includes(r));

const writeManifest = (files, copies, forkedList) => {
  // source 写成相对仓库根的路径。
  //
  // 原来写的是 path.resolve 出来的绝对路径，于是清单里躺着
  // C:\Users\<用户名>\WorkBuddy\<时间戳>\shipcheck —— 这是个公开仓库，
  // 那条路径既泄漏了本机目录结构，对别人也完全没用（他没有这个目录）。
  // 相对路径换台机器照样解析得出来；真在别的盘上（relative 会给出 ../..），
  // 那也仍然可用，只是难看。
  const relSrc = path.relative(ROOT, src) || '.';
  const man = {
    _说明: 'engine/ 是从源仓库同步来的副本。files = 源的样子，copies = 副本的样子，'
      + 'forked = 有意与源不同、同步时跳过的文件。判据见 lib/engine-fresh.mjs。'
      + 'source 是相对仓库根的路径，别改成绝对路径（这是公开仓库）。',
    source: relSrc.split(path.sep).join('/'),
    vendoredAt: new Date().toISOString(),
    fileCount: rels.length,
    files,
    copies,
    forked: forkedList,
  };
  fs.writeFileSync(MANIFEST, JSON.stringify(man, null, 2) + '\n');
  return man;
};

// 先把 forked 的变动落盘，下面的统一判据才读得到（判据只有一份，在 lib/engine-fresh.mjs）。
if (forkArgs.length || unfork.length) {
  writeManifest(oldHashes, oldCopies, forked);
}

if (acceptOnly) {
  // --accept 的语义：**当前状态就是基准**，一个文件都不动。
  // 用在两种场合：① 副本里的改动是要保留的（还没回填到源）；
  // ② 反向回填之后，源已经追上副本，基准需要跟着刷新。
  //
  // 没有源就**绝不能**往下走：srcHashes 此时是 {}，writeManifest 会把清单
  // 写成空文件，看起来"基准已刷新（0 个文件）"，实际是把基准清空了 ——
  // 之后所有旧问题都变"新增"，红灯一片，而原因没人看得出来。
  // （--check 允许没有源，所以这条保护不能只靠上面那个 if。）
  if (!src) {
    console.error('--accept 需要源仓库：没有源就没有"当前状态"可当基准。');
    console.error('  SHIPCHECK_ROOT=D:/code/shipcheck node bin/vendor-engine.mjs --accept');
    process.exit(2);
  }
  writeManifest(srcHashes, curCopies, forked);
  console.log(`基准已刷新（${rels.length} 个文件，未改动任何文件）。`);
  const diff = rels.filter(r => srcHashes[r] !== curCopies[r]);
  if (diff.length) {
    console.log(`  源与副本仍不同 ${diff.length} 个：`);
    for (const r of diff) {
      console.log(`    ${forked.includes(r) ? `· ${r}  已声明为分叉，同步时不会碰它` : `! ${r}  未声明分叉 —— 下次同步会被源覆盖`}`);
    }
  } else {
    console.log('  源与副本内容全部一致。');
  }
  if (forked.length) console.log(`  声明的分叉：${forked.join(', ')}`);
  process.exit(0);
}

// ── 判据只有一份：lib/engine-fresh.mjs ─────────────────────────────
//
// 这里**不自己再写一遍**"源和副本哪个新"。写了就是两套口径，
// 而两套口径的下场这一轮已经见过两次：
//   · scan.mjs 里判断正则字面量一严一松 → 一个 critical 假警报
//   · 灯板和 agent 两条路各写一份忽略清单 → 同一个项目两种结论
const { engineFreshness } = await import(pathToFileURL(path.join(ROOT, 'lib', 'engine-fresh.mjs')).href);
const fresh = engineFreshness(ROOT);

if (checkOnly) {
  if (!old) {
    console.log('engine/ 还没有同步记录（没有 VENDOR.json），无法判断版本。');
    process.exit(1);
  }
  if (fresh.state === 'nosource') {
    // clone 下来的仓库没有源仓库，这里没有"动作"可做，退出码 0。
    // 但绝不能顺着往下走成 stale 的提示 —— 那会让人以为"该同步了"，
    // 而他手上没有源可以同步。
    console.log(`engine/ ${fresh.detail}`);
    console.log('（源仓库不进公开仓库，所以"与源一致"这件事没法验证 —— 这里不假装验证过。）');
    process.exit(0);
  }
  if (fresh.state === 'ok') {
    // detail 自己就说全了（文件数 / 基准时间 / 分叉），这里不再拼第二段 ——
    // 拼了就是括号套括号，读起来像程序在自言自语。
    console.log(`engine/ ${fresh.detail}`);
    process.exit(0);
  }
  console.log(`engine/ 需要动作：${fresh.detail}`);
  if (fresh.state === 'rebase') {
    console.log('\n内容已经一致，只是基准过期 —— 刷新基准即可，不要动文件：');
    console.log('  node bin/vendor-engine.mjs --accept');
    process.exit(1);
  }
  if (fresh.state === 'diverged') {
    console.log('\n副本里有本地改动。直接同步会用源覆盖它们。');
    console.log('  这些改动要保留  → node bin/vendor-engine.mjs --accept');
    console.log('  确认可以丢掉    → node bin/vendor-engine.mjs --force');
    process.exit(1);
  }
  // stale：两边不一致。方向可能是"该同步"也可能是"该回填"，不能替人决定。
  console.log('\n先确认方向，别直接同步：');
  console.log('  副本更新（该回填到源）→ 把副本的文件拷进源仓库，然后 --accept');
  console.log('  源更新（该同步到副本）→ node bin/vendor-engine.mjs');
  console.log('  本来就该不同（分叉）  → node bin/vendor-engine.mjs --fork <文件>');
  process.exit(1);
}

// ---------- 执行同步（源 → 副本）----------
//
// 同步只做一件事：把**源里有、且没被声明为分叉**的文件拷过来。
// 分叉文件一律跳过 —— 这是"--force 也不会毁掉分叉"的保证。
const toSync = rels.filter(r => !forked.includes(r) && srcHashes[r] !== curCopies[r]);
const localEdits = rels.filter(r => curCopies[r] && oldCopies[r] && curCopies[r] !== oldCopies[r]);

if (localEdits.length && !force) {
  console.error('拒绝同步：副本里有本地改动，同步会用源覆盖它们。');
  for (const r of localEdits) console.error(`  ! ${r}`);
  console.error('');
  console.error('  这些改动要保留  → node bin/vendor-engine.mjs --accept');
  console.error('  确认可以丢掉    → node bin/vendor-engine.mjs --force');
  process.exit(3);
}

if (!toSync.length) {
  console.log('没有需要同步的文件。');
  if (forked.length) console.log(`  跳过的声明分叉：${forked.join(', ')}`);
  if (fresh.state === 'rebase') {
    console.log('  内容已一致，基准过期 —— 建议刷新：node bin/vendor-engine.mjs --accept');
  }
  process.exit(0);
}

for (const r of toSync) {
  const to = path.join(DEST, r);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(path.join(src, r), to);
  console.log(`  同步 ${r}`);
}

const afterCopies = Object.fromEntries(rels.map(r => {
  const p = path.join(DEST, r);
  return [r, fs.existsSync(p) ? sha(p) : null];
}));

// 源里已经删掉的规则，副本里还留着 —— 不自动删。
// 删文件是不可逆动作，而"多一条规则"通常只影响误报，不影响正确性。
// 报出来让人决定，比替人决定安全。
const removed = Object.keys(oldHashes).filter(r => !rels.includes(r));
if (removed.length) {
  console.log('注意：以下文件在副本里有、源里已没有（未删除，请自行确认）：');
  for (const r of removed) console.log(`  - ${r}`);
}

writeManifest(srcHashes, afterCopies, forked);

console.log(`已同步 ${toSync.length} 个文件 ← ${src}`);
if (forked.length) console.log(`  跳过的声明分叉：${forked.join(', ')}`);
console.log(`清单：${MANIFEST}`);
