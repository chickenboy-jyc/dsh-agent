#!/usr/bin/env node
// 打包便携版 exe：把一个 Electron 运行时和这个项目拼成一个能双击的目录。
//
// ── 为什么手工组装，不用 electron-builder ──────────────────────────
//
// 三个原因，都跟"这个仓库零依赖"有关：
//   1. electron-builder 会拉几百个 npm 包进来，而本仓库到现在是零依赖
//      （`lockfile` 那盏灯之所以是绿的"零依赖，无需锁文件"，靠的就是这个）
//   2. 它默认产出安装包（NSIS），而便携版更适合这个工具：
//      没有常驻服务、没有注册表项，拷走就能用
//   3. 最关键：Electron 的 zip 在这台机器上**已经有了**（见 electron/Cache）。
//      手工组装不联网也能出一个能跑的 exe，而 builder 第一步就要下载
//
// ── 产出的东西 ────────────────────────────────────────────────────
//
//   dist/希孚之翼-win32-x64/
//     希孚之翼.exe          ← 双击这个
//     electron.exe          ← 和上一个是同一个文件（硬链接，不占第二份空间）
//     resources/app/        ← 整个项目（可以直接改，改完重启就生效）
//     ...Electron 运行时
//
// 便携版的意思：把这个目录拷到任何一台 Windows 机器上都能跑，不需要装 Node。
//
// ── 两个名字为什么都留 ────────────────────────────────────────────
//
// 中文名是给人双击的（`希孚之翼.exe` 在某些终端里打不出来），英文别名
// `electron.exe` 是给脚本/文档/排错用的。用硬链接而不是复制：同一个 NTFS 文件两个名字，
// 体积不变 —— 复制等于凭空多出 180MB，那是没人愿意为一个中文名付的代价。

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { auditAppDir } from './audit-app.mjs';

const ROOT = path.join(import.meta.dirname, '..');
const DIST = path.join(ROOT, 'dist');
const APP_NAME = '希孚之翼';

// 需要的 Electron 版本。31 是稳定线；45 太新，打包工具链还没跟上。
const WANT = '31.7.7';

function findElectronZip() {
  const cache = path.join(os.homedir(), 'AppData', 'Local', 'electron', 'Cache');
  if (!fs.existsSync(cache)) return null;
  const want = `electron-v${WANT}-win32-x64.zip`;
  // 先找精确版本，再退回任意 win32-x64
  const all = [];
  for (const dir of fs.readdirSync(cache)) {
    const p = path.join(cache, dir);
    let st;
    try { st = fs.statSync(p); } catch { continue; }
    if (st.isFile() && /^electron-v[\d.]+-win32-x64\.zip$/.test(dir)) all.push({ p, name: dir });
    if (st.isDirectory()) {
      for (const f of fs.readdirSync(p)) {
        if (/^electron-v[\d.]+-win32-x64\.zip$/.test(f)) all.push({ p: path.join(p, f), name: f });
      }
    }
  }
  const exact = all.find(x => x.name === want);
  if (exact) return exact.p;
  // 退而求其次：版本号最大的那个（字符串排序对 45.0.0 也成立，因为都是两位数以内）
  all.sort((a, b) => b.name.localeCompare(a.name, 'en', { numeric: true }));
  return all[0]?.p || null;
}

const zip = findElectronZip();
if (!zip) {
  console.error(`找不到 Electron 运行时（要 electron-v*-win32-x64.zip）。
先联网跑一次：npx --yes electron@${WANT} --version
它会把这个 zip 下到 ~/AppData/Local/electron/Cache，之后再打包就不用联网了。`);
  process.exit(1);
}
console.log(`  Electron  ${path.basename(zip)}`);
console.log(`  ${zip}`);

// 1) 解压到一个干净的目录
const OUT = path.join(DIST, `${APP_NAME}-win32-x64`);
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

console.log('  解压运行时…');
// 用 PowerShell 的 Expand-Archive：Windows 上一定存在，且比手工解 zip 可靠
execFileSync('powershell.exe', [
  '-NoProfile', '-NonInteractive', '-Command',
  `Expand-Archive -LiteralPath '${zip.replace(/'/g, "''")}' -DestinationPath '${OUT.replace(/'/g, "''")}' -Force`,
], { stdio: ['ignore', 'inherit', 'inherit'], timeout: 300000 });

// 2) 把项目放进 resources/app
const APP = path.join(OUT, 'resources', 'app');
fs.mkdirSync(APP, { recursive: true });

// 打进去的东西分两类，界线是"运行时要不要用"：
//
//   进包：bin / lib / tools / engine / web / electron —— 服务、判据、页面、主进程
//   不进包：fixtures
//
// ── fixtures 为什么挑这三个文件 ──────────────────────────────────
//
// 这个目录里混了两种东西：
//   mock-script.json / mock-faults.json  ← 五阶段链路跑的是这两个"剧本"，
//                                           服务端 readFileSync 读它们，缺了就是 500
//   known-bugs.mjs                        ← **故意有 bug** 的样本，给自测当靶子
//
// ── known-bugs.mjs 为什么原先不打包，以及为什么改主意 ─────────────
//
// 原先的理由是：整目录搬进去，产物拿自己当目标跑灯板，那三个"故意埋的
// 问题"会被判红，看着像工具自己做砸了。
//
// 2026-12-14 实测把这个理由推翻了，代价比它防的那点事大得多：
//   包里没有 known-bugs.mjs 时，`resources/app/bin/selftest.mjs`
//   跑到第 164 条（共 334）直接 ENOENT 崩栈 —— 因为召回率那一组要读它当答案。
//   也就是说**交付出去的包没有可用的自测**：用户或下游 agent 一跑，
//   看到的是 Node 堆栈，只会判断"这个工具坏了"。
//   另外 4 条路径注入断言也会连带失败（拿不存在的文件当靶子，
//   isFile() 判否 → 退回目录拼接 → 又出现双层路径），于是那 4 条红
//   看起来像路径解析又坏了，实际是文件不在。
//
// 而被防的那个场景需要用户**主动把安装目录当目标**才会发生：
// 首屏目标框是空的（web/app.js 只从 localStorage 恢复上次的值），
// 不会自动扫自己。真去扫了，那几盏红也是真的（样本里确实埋了 bug），
// 只是需要解释 —— 这比"自测崩栈"好解释得多。
//
// 结论：宁可让用户在主动扫自己时装到 1 盏"可解释的红"
// （实测就是 type_crash 这一盏，来自那行 `isSale7.test(...)`），
// 也不能让自测在包里崩掉。前者是信息，后者是事故。
const COPY = ['bin', 'lib', 'tools', 'engine', 'web', 'electron', 'README.md', 'LICENSE'];
const COPY_FILE = [
  'fixtures/mock-script.json', 'fixtures/mock-faults.json',
  // 自测的靶子，见上面那段。13.5KB，不打包等于交付一个跑不完的自测。
  'fixtures/known-bugs.mjs',
  // shipcheck CLI 那组断言（2026-12-18 并进来的）也用两个对照样本当靶子：
  // bug-sample 是"该报的"，clean-sample 是"不该报的（0 处）"。
  // 少任一，包里跑 bin/selftest.mjs 会 ENOENT 崩栈 —— 同上，自测崩比少一条严重。
  'fixtures/bug-sample.mjs', 'fixtures/clean-sample.mjs',
  // 体检的排除清单要跟着进包（2026-12-25 实测）：不带它的话，包里自扫会把
  // web/_uicheck.html（探针页，不参与产品）当成"前端页带内部信息"报红 ——
  // 打包自检于是多出一盏"不是埋雷样本的红"，自检挂。
  // 包里自扫和仓库自扫必须是同一套名单，否则同一个工具在包里和仓库里说法不一样。
  '.shipcheckignore',
];
const SKIP_DIR = new Set(['node_modules', '.git', 'runs', 'logs', 'out', 'dist']);

function copyTree(src, dst) {
  const st = fs.statSync(src);
  if (st.isDirectory()) {
    fs.mkdirSync(dst, { recursive: true });
    for (const name of fs.readdirSync(src)) {
      if (SKIP_DIR.has(name)) continue;
      // 备份文件不进包：*.bak-时间戳 是我改代码时的临时文件，打包进去只是噪音
      if (/\.bak\d?(-|$)/.test(name)) continue;
      copyTree(path.join(src, name), path.join(dst, name));
    }
    return;
  }
  fs.copyFileSync(src, dst);
}

for (const item of COPY) {
  const src = path.join(ROOT, item);
  if (!fs.existsSync(src)) continue;
  copyTree(src, path.join(APP, item));
}

for (const rel of COPY_FILE) {
  const src = path.join(ROOT, ...rel.split('/'));
  if (!fs.existsSync(src)) {
    // 剧本文件缺失不能静默跳过：少了它五阶段一跑就 500，
    // 而现场表现是"链路那一块全红"，人不会想到是打包漏了文件。
    console.error(`打包缺文件：${rel}（五阶段链路要用它，不能跳过）`);
    process.exit(1);
  }
  const dst = path.join(APP, ...rel.split('/'));
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
}

// 3) app 的 package.json：main 必须指向 electron 入口。
//    不能直接用根 package.json —— 那个的 main 是给 npm bin 用的。
//    这也不是"抄一份配置"：这是**打包视图**，只保留运行时需要的字段。
//
// ── 这里绝对不能写 type: module ─────────────────────────────────
//
// 主进程是 .cjs，本来不受 type 影响；但实测带着 type:module 打包后
// **双击静默起不来**（无窗口、无报错、无日志）。原因没完全查清之前
// 最稳的做法就是别写它 —— bin/lib 全是 .mjs 后缀，本来就不需要 type。
// electron/selftest.mjs 里有一条断言专门守着这个配置项。
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const appPkg = {
  name: pkg.name,
  version: pkg.version,
  description: pkg.description,
  main: 'electron/main.cjs',
  private: true,
  // license 要跟着带上：注释里是「源码可见限制许可，不是 MIT」，包里那份副本
  // 拿自己跑 bin/selftest.mjs 时有一条断言就是查它（PASS 540 / FAIL 1 的
  // 唯一那条就是这个字段被精简掉了）。LICENSE 文件本来就在 COPY 里。
  license: pkg.license,
};

// scripts 要带上，但不能原样带。
//
// 原因：灯板里有两盏灯（"有测试能跑"、"有 CI 或一键脚本"）判的是
// **package.json 里有没有可跑的脚本**。打包视图如果把这些字段全砍掉，
// 打包产物拿自己当目标一跑，这两盏必然红 —— 而红的原因是"我把字段删了"，
// 不是"这个项目没有测试"。这种红是假阳性，比不显示更糟。
//
// 只保留包内确实跑得起来的那些（bin/ 和 electron/ 都在包里）：
const KEEP_SCRIPTS = ['test', 'selftest', 'check', 'checkup', 'external', 'envcheck', 'shipcheck'];
appPkg.scripts = {};
for (const k of KEEP_SCRIPTS) {
  if (pkg.scripts && pkg.scripts[k]) appPkg.scripts[k] = pkg.scripts[k];
}

fs.writeFileSync(path.join(APP, 'package.json'), JSON.stringify(appPkg, null, 2), 'utf8');

// 3.5) 交付前审计：这个目录是要拷给别人用的，里面不许有自己的东西。
//      key 文件、.env、日志、.bak、本机用户名/家目录路径 —— 有就中止打包，
//      不是"提醒一下"：黄字在终端里会被刷过去，发出去就是事故。
{
  const audit = auditAppDir(APP);
  if (!audit.ok) {
    console.error(`\n  打包中止：目录里有不该发出去的东西（${audit.problems.length} 条）`);
    for (const x of audit.problems) console.error('    · ' + x);
    console.error('  修掉再打。审计规则在 electron/audit-app.mjs。');
    process.exit(1);
  }
  console.log(`  审计  ${audit.files} 个文件，没有 key / 日志 / 本机路径`);
}

// 4) exe 改名 + 留一个英文硬链接
const exeSrc = path.join(OUT, 'electron.exe');
if (!fs.existsSync(exeSrc)) {
  console.error('Electron 运行时里没有 electron.exe —— 解压是不是不完整？');
  process.exit(1);
}
const exeDst = path.join(OUT, `${APP_NAME}.exe`);
fs.renameSync(exeSrc, exeDst);
try {
  // 硬链接：同一个文件两个名字，体积不翻倍。
  // 失败也不致命（比如 dist 被放到 exFAT 上），只是少了那个英文别名。
  fs.linkSync(exeDst, exeSrc);
} catch (e) {
  console.log(`  （英文别名没建成：${e.code || e.message}）`);
}

// 5) 图标：有就换，没有就用 Electron 默认的。
//    Windows 上图标烧在 exe 资源段里，改不了（那要用 rcedit）。
//    这里能做的是把 .ico 放在 exe 旁边 + 在窗口上用它，任务栏图标能对上。
const ico = path.join(ROOT, 'electron', 'app.ico');
if (fs.existsSync(ico)) {
  fs.copyFileSync(ico, path.join(OUT, 'app.ico'));
}

// 6) 算一下体积，写进交付说明
//
// 必须按 inode 去重：exe 有两个名字（硬链接），按路径累加会把 180MB 算两遍，
// 报出 431MB —— 而磁盘上其实只有 259MB。交付说明里的数字得是真的。
function dirSize(d, seen = new Set()) {
  let b = 0;
  for (const n of fs.readdirSync(d)) {
    const p = path.join(d, n);
    const s = fs.statSync(p);
    if (s.isDirectory()) { b += dirSize(p, seen); continue; }
    if (s.ino && seen.has(s.ino)) continue;
    if (s.ino) seen.add(s.ino);
    b += s.size;
  }
  return b;
}

const totalMB = (dirSize(OUT) / 1024 / 1024).toFixed(0);
const appKB = Math.round(dirSize(APP) / 1024);

console.log('');
console.log(`  完成  ${exeDst}`);
console.log(`  体积  ${totalMB} MB（其中项目本身 ${appKB} KB，其余是 Electron 运行时）`);
console.log('');
console.log('  双击那个 exe 就能跑，不需要装 Node。');
console.log('  整个目录拷走也能用（便携版）。');
