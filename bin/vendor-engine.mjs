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
// 用法：
//   node bin/vendor-engine.mjs              # 从默认源同步
//   node bin/vendor-engine.mjs --check      # 只检查是否落后，不改文件（退出码 1 = 落后）
//   SHIPCHECK_ROOT=<路径> node bin/vendor-engine.mjs

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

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
if (!src) {
  console.error('找不到源仓库。用 SHIPCHECK_ROOT 指定，例如：');
  console.error('  SHIPCHECK_ROOT=D:/code/shipcheck node bin/vendor-engine.mjs');
  process.exit(2);
}

const rels = listTargets(src);
const srcHashes = Object.fromEntries(rels.map(r => [r, sha(path.join(src, r))]));

const checkOnly = process.argv.includes('--check');
// --accept：不覆盖任何文件，只把**当前副本**记为新的基准。
// 用在"副本里的改动是要保留的、但源还跟不上"的时候。没有这个开关，
// 那些改动就只剩两条路：被同步冲掉，或者清单永远说谎。
const acceptOnly = process.argv.includes('--accept');
// --force：明知副本被本地改过，仍然用源覆盖它。
const force = process.argv.includes('--force');

// 旧清单：用来判断"落后了哪些""多了哪些"
let old = null;
try { old = JSON.parse(fs.readFileSync(MANIFEST, 'utf8')); } catch { /* 第一次同步 */ }
const oldHashes = old?.files || {};
const oldCopies = old?.copies || oldHashes;   // 老清单没有 copies，退回用 files

const changed = rels.filter(r => oldHashes[r] !== srcHashes[r]);
const added = rels.filter(r => !(r in oldHashes));
const removed = Object.keys(oldHashes).filter(r => !rels.includes(r));

// 副本当前实际长什么样。这一步以前完全没有 —— 于是"副本被本地改过"这件事
// 在自检和 --check 里都看不见，而补救命令恰好会把那些改动冲掉。见 lib/engine-fresh.mjs 的说明。
const curCopies = Object.fromEntries(rels.map(r => {
  const p = path.join(DEST, r);
  return [r, fs.existsSync(p) ? sha(p) : null];
}));
const localEdits = rels.filter(r => old && curCopies[r] && oldCopies[r] && curCopies[r] !== oldCopies[r]);
const copyMissing = rels.filter(r => !curCopies[r]);

if (acceptOnly) {
  if (!old) {
    console.error('还没有清单，没有"基准"可接受。先正常同步一次。');
    process.exit(1);
  }
  const man = {
    ...old,
    copies: curCopies,
    localEdits,
    acceptedAt: new Date().toISOString(),
  };
  fs.writeFileSync(MANIFEST, JSON.stringify(man, null, 2) + '\n');
  console.log(`已把当前副本记为基准（${rels.length} 个文件）。`);
  if (localEdits.length) {
    console.log(`  接受了 ${localEdits.length} 处本地改动：${localEdits.join(', ')}`);
    console.log('  这些改动现在算"应有状态"，以后只有再改它们才会被报出来。');
    console.log('  它们还没进源仓库 —— 要长期保留的话，记得回填到源。');
  } else {
    console.log('  （副本和清单本来就一致，只刷新了基准时间）');
  }
  process.exit(0);
}

if (checkOnly) {
  if (!old) {
    console.log('engine/ 还没有同步记录（没有 VENDOR.json），无法判断版本。');
    process.exit(1);
  }
  const problems = [];
  if (localEdits.length) problems.push(`副本被本地改过：${localEdits.join(', ')}`);
  if (copyMissing.length) problems.push(`副本缺文件：${copyMissing.join(', ')}`);
  if (changed.length) problems.push(`源比副本新：${changed.filter(r => !added.includes(r)).join(', ') || '（都是新增）'}`);
  if (added.length) problems.push(`源里有、副本没有：${added.join(', ')}`);
  if (removed.length) problems.push(`副本有、源里已没有：${removed.join(', ')}`);

  if (!problems.length) {
    const accepted = (old.localEdits || []).length;
    console.log(`engine/ 与源一致（${rels.length} 个文件，同步于 ${old.vendoredAt}${accepted ? `，含 ${accepted} 处已接受的本地改动` : ''}）`);
    if (accepted) console.log(`  已接受的本地改动：${old.localEdits.join(', ')}（还没回填到源）`);
    process.exit(0);
  }
  console.log('engine/ 与源不一致：');
  for (const p of problems) console.log(`  - ${p}`);
  if (localEdits.length) {
    console.log('\n注意：直接同步会用源覆盖上面这些本地改动。');
    console.log('  要保留改动 → node bin/vendor-engine.mjs --accept');
    console.log('  不要了     → node bin/vendor-engine.mjs --force');
  } else {
    console.log('\n同步：node bin/vendor-engine.mjs');
  }
  process.exit(1);
}

// ---------- 执行同步 ----------
// 副本被本地改过就必须先问一声。不拦的话，这个脚本按文档一跑，
// 那些改动就没了 —— 而它当时打印的是"已同步"，看起来一切正常。
if (localEdits.length && !force) {
  console.error('拒绝同步：副本里有本地改动，同步会用源覆盖它们。');
  for (const r of localEdits) console.error(`  ! ${r}`);
  console.error('');
  console.error('  这些改动要保留  → node bin/vendor-engine.mjs --accept');
  console.error('  确认可以丢掉    → node bin/vendor-engine.mjs --force');
  process.exit(3);
}

for (const r of rels) {
  const to = path.join(DEST, r);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(path.join(src, r), to);
}

// 源里已经删掉的规则，副本里还留着 —— 不自动删。
// 删文件是不可逆动作，而"多一条规则"通常只影响误报，不影响正确性。
// 报出来让人决定，比替人决定安全。
if (removed.length) {
  console.log('注意：以下文件在副本里有、源里已没有（未删除，请自行确认）：');
  for (const r of removed) console.log(`  - ${r}`);
}

const manifest = {
  _说明: 'engine/ 是从源仓库同步来的副本。不要手改这里，改源仓库再跑 node bin/vendor-engine.mjs。'
    + ' files 是同步那一刻源的样子，copies 是副本的样子 —— 两份都记，才能查出"副本被本地改过"。',
  source: src,
  vendoredAt: new Date().toISOString(),
  fileCount: rels.length,
  files: srcHashes,
  copies: srcHashes,
  localEdits: [],
};
fs.writeFileSync(MANIFEST, JSON.stringify(manifest, null, 2) + '\n');

console.log(`已同步 ${rels.length} 个文件 ← ${src}`);
if (added.length) console.log(`  新增 ${added.length}：${added.join(', ')}`);
const modified = changed.filter(r => !added.includes(r));
if (modified.length) console.log(`  更新 ${modified.length}：${modified.join(', ')}`);
if (!added.length && !modified.length) console.log('  （内容无变化，只刷新了时间戳）');
console.log(`清单：${MANIFEST}`);
