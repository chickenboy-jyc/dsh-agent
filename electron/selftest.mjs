// 打包后的自检：验证"这包能不能用"，不只是"文件在不在"。
//
// ── 为什么需要它 ──────────────────────────────────────────────────
//
// 打包最容易出的错不是崩溃，是**缺文件**：少一个 web/、少一个 fixtures/、
// 或者 package.json 的 main 指错 —— 而表现都是"双击没反应"或"页面空白"。
// 这种错在开发目录里永远复现不了，只有打包产物里有。
//
// 所以这个脚本跑的是**打包后的那一份**（resources/app 里的），不是源码。
//
// ── 怎么跑 ────────────────────────────────────────────────────────
//
//   set ELECTRON_RUN_AS_NODE=1 && 希孚之翼.exe resources\app\electron\selftest.mjs
//
// 用 ELECTRON_RUN_AS_NODE 是为了不开窗口也能验证服务这一层。
// 注意：从 Electron 宿主（比如某些 IDE）里启动时，环境里可能已经带着
// ELECTRON_RUN_AS_NODE=1，那反而是好事；但从命令行手动跑 GUI 时
// 必须显式清掉它，否则 exe 会以 node 模式运行、不弹窗口。

import fs from 'node:fs';
import path from 'node:path';

const APP = path.resolve(import.meta.dirname, '..');
const PORT = process.env.DSH_PORT || '7807';
process.env.PORT = PORT;

let fail = 0;
const ok = (name, cond, detail = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : '  — ' + detail}`);
  if (!cond) fail++;
};

// ── 1. 该在的东西在不在 ──
//
// 这一组看起来像废话，但打包漏文件就是这么发生的：
// copyTree 遇到一个不认识的目录名就跳过，而且**不会报错**。
const NEED = [
  'bin/server.mjs', 'bin/agent.mjs', 'bin/checkup.mjs', 'bin/selftest.mjs',
  'lib/orchestrator.mjs', 'lib/guards.mjs', 'lib/checkup.mjs',
  'tools/index.mjs',
  'engine/lib/engine.mjs', 'engine/lib/external.mjs',
  'engine/rules/silent-catch.mjs',
  // 页面底图也算"打包里必须有"：少了它页面照样能开，只是背景静默消失 —— 那种坏最难发现。
  'web/index.html', 'web/style.css', 'web/app.js', 'web/bg.jpg',
  'fixtures/mock-script.json',
  'electron/main.cjs', 'electron/preload.cjs',
  // 启动画面：少了它主窗口照样能开，但打开的第一眼会是一个纯色空窗（先显示白屏再出内容）。
  'electron/splash.html', 'electron/splash.jpg',
  'package.json',
];
for (const f of NEED) {
  ok(`打包里有 ${f}`, fs.existsSync(path.join(APP, f)));
}

// ── 2. package.json 的 main 指对了没有 ──
const pkg = JSON.parse(fs.readFileSync(path.join(APP, 'package.json'), 'utf8'));
ok('package.json 的 main 指向一个真实文件',
  !!pkg.main && fs.existsSync(path.join(APP, pkg.main)), pkg.main);

// type: module 会和 .cjs 主进程打架 —— 实测过：带着它会静默起不来。
// 这里不是"检查风格"，是检查一个已知会致命的配置项。
ok('package.json 没有 type:module（会和 .cjs 主进程打架）', pkg.type !== 'module', String(pkg.type));

// ── 3. 服务真的能起来 ──
console.log('');
console.log(`启动服务（端口 ${PORT}）…`);
let ready = false;
try {
  await import(pathToFileURLSafe(path.join(APP, 'bin', 'server.mjs')));
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/api/runs`, { signal: AbortSignal.timeout(1200) });
      if (r.ok) { ready = true; break; }
    } catch { /* 还在起 */ }
    await new Promise(r => setTimeout(r, 250));
  }
} catch (e) {
  console.log('  启动时抛错：' + e.message);
}
ok('服务在 15 秒内应答', ready);

if (!ready) {
  console.log('');
  console.log('服务没起来，后面几项没法测。看 logs/server.log。');
  process.exit(1);
}

// ── 4. 页面资源拿得到 ──
for (const [p, mustHave] of [['/', '<title>'], ['/style.css', ':root'], ['/app.js', '/api/checkup']]) {
  let body = '';
  try { body = await (await fetch(`http://127.0.0.1:${PORT}${p}`)).text(); } catch { /* 下面判 */ }
  ok(`GET ${p} 返回内容`, body.includes(mustHave), `len=${body.length}`);
}

// ── 5. 灯板能出结论（不是 500，也不是空）──
//
// 拿 app 自己当目标：它一定存在、一定有 package.json、一定不是空的。
// 而且这样测的是"完整判据链"，包括外部检查器那一步。
//
// 注意 Origin 必须显式带：服务端只接受"本工具自己页面"发的写请求（挡 CSRF）。
// 这个自检是脚本，不是页面，所以得把自己声明成本机同源 —— 漏了就会拿到 403，
// 而 403 的响应里没有 tally，后面读 board.tally.green 会直接抛 TypeError，
// 表现成"打包坏了"，实际只是自检自己没带够头（2026-12-11 踩过）。
let board = null;
try {
  const r = await fetch(`http://127.0.0.1:${PORT}/api/checkup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: `http://127.0.0.1:${PORT}` },
    body: JSON.stringify({ target: APP }),
    signal: AbortSignal.timeout(180000),
  });
  board = await r.json();
  ok('灯板返回 200', r.ok, `HTTP ${r.status} ${JSON.stringify(board).slice(0, 120)}`);
} catch (e) {
  ok('灯板返回 200', false, e.message);
}

if (board && board.tally) {
  ok('灯板有 13 项判据', (board.results || []).length === 13, String((board.results || []).length));
  ok('每项都有 state 且只有三种值',
    (board.results || []).every(r => ['green', 'red', 'gray'].includes(r.state)));
  ok('每项都带判据原文', (board.results || []).every(r => String(r.rule || '').length > 10));
  ok('每盏灰灯都说得出为什么',
    (board.results || []).filter(r => r.state === 'gray').every(r => String(r.why || '').trim()));
  // 不能整排全灰：那说明"跑起来了但什么都没判"，等于没测
  ok('不是整排灰（至少判成了几项）',
    (board.results || []).filter(r => r.state !== 'gray').length >= 6,
    JSON.stringify(board.tally));

  // ── 唯一允许的红：故意埋 bug 的样本 ─────────────────────────────
  //
  // 2026-12-14：fixtures/known-bugs.mjs 之前不进包，于是包里那个
  // `bin/selftest.mjs` 跑到召回率一组直接 ENOENT 崩栈 —— 交付出去的自测
  // 跑不完。补进包之后，扫安装目录就会看到一盏 type_crash 的红，
  // 因为那文件里确实埋着 `if (isSale7.test(...))`（布尔没有 .test，必崩）。
  // 换句话说：**这盏红是对的，工具没坏。**
  //
  // 但"对的红的"和"坏掉的红的"在屏幕上长得一模一样，而这里紧接着
  // 又要打"打包自检全通过"—— 一个自检一边说通过、一边显示不通过 1，
  // 这种自相矛盾比红灯本身更糟。
  //
  // 所以把它钉成断言，而不是当成噪音忽略：
  //   · 红可以存在，但**只能是 type_crash**，且必须来自 fixtures/known-bugs.mjs
  //   · 换成别的判据红了 → 立刻失败（说明真出问题了）
  //   · 那盏红消失了 → 也失败（说明夹具没进包，自测又会崩回 ENOENT）
  // 这样这盏红从"需要人脑解释的噪音"变成"能自证的回归锁"。
  // 2026-12-18 起允许的样本有两个：`fixtures/known-bugs.mjs`（召回率考题）和
  // `fixtures/bug-sample.mjs`（shipcheck CLI 的对照样本，并进来时一起进的包）——
  // 后者同样埋着 `if (_isSale7.test(q))`，所以那盏 type_crash 本来就是它该报的。
  const reds = (board.results || []).filter(r => r.state === 'red');
  const redIds = reds.map(r => r.id).sort().join(',');
  // 用 `rel`（相对目标的路径）而不是 `file`（绝对路径）：
  // 绝对路径里含用户名和安装位置，断言绑在上面换个目录就假失败。
  const SAMPLE_FILES = ['fixtures/known-bugs.mjs', 'fixtures/bug-sample.mjs'];
  const redFromSample = reds.every(r => (r.evidence || []).every(e =>
    e && SAMPLE_FILES.some(s => e.rel === s || String(e.file || '').endsWith(s))));
  // 2026-12-25：`.shipcheckignore` 现在跟着进包（web/_uicheck.html 是探针页，包里自扫
  // 不该把它当「前端页泄露」报红），而它的第一条就是 `fixtures/` —— 埋雷样本在包里被排除，
  // 所以那盏 type_crash 的红**不会出现**。两种情形都合法，但必须能对上号：
  //   · 排除清单在场、且排掉了 fixtures/ → 红 = 0，但夹具必须还在包里（否则 bin/selftest 会 ENOENT）
  //   · 没有排掉 fixtures/ → 红只能是来自埋雷样本的 type_crash（老行为）
  const ignPath = path.join(APP, '.shipcheckignore');
  const ignSrc = fs.existsSync(ignPath) ? fs.readFileSync(ignPath, 'utf8') : '';
  const fixturesIgnored = /^\s*fixtures\/?\s*$/m.test(ignSrc);
  const fixturesPacked = SAMPLE_FILES.every(s => fs.existsSync(path.join(APP, ...s.split('/'))));
  ok('唯一允许的红：排除清单在场时 0 红（埋雷样本被 fixtures/ 那条排掉），否则只能是来自埋雷样本的 type_crash',
    fixturesPacked && (fixturesIgnored ? redIds === '' : (redIds === 'type_crash' && redFromSample)),
    fixturesIgnored
      ? `fixtures/ 已排除 · 红=${redIds || '(无)'} · 夹具${fixturesPacked ? '在包里' : '不在包里'}`
      : `红=${redIds || '(无)'}${redFromSample ? '' : '（但证据不来自埋雷样本，红来自别处）'}`);

  // ── 启动画面：至少停 3 秒，且和进度线的动画时长是同一个数 ──
  // 两处各写一个"3"是刻意的（一处 JS 一处 CSS），所以钉一条断言防它们漂开：
  // 进度线走满了画面还在 / 画面收了线还没满，都会让人以为卡住。
  const mainSrc = fs.readFileSync(path.join(APP, 'electron', 'main.cjs'), 'utf8');
  const splashSrc = fs.readFileSync(path.join(APP, 'electron', 'splash.html'), 'utf8');
  ok('启动画面：至少停 3 秒（SPLASH_MIN_MS=3000），和进度线动画时长（3s）一致',
    /SPLASH_MIN_MS\s*=\s*3000/.test(mainSrc) && /animation:\s*load\s+3s/.test(splashSrc));

  console.log('');
  console.log(`  灯板结果：通过 ${board.tally.green} / 不通过 ${board.tally.red} / 不确定因素 ${board.tally.gray}`);
  console.log(`  规模：${board.scale.files} 个文件 / ${(board.scale.lines / 1000).toFixed(1)} 千行`);
  if (reds.length) {
    console.log('  那盏红是埋雷样本（fixtures/known-bugs.mjs / bug-sample.mjs）里故意埋的 bug（布尔当正则用），不是打包坏了。');
  }
}

console.log('');
console.log(fail === 0 ? '打包自检全通过' : `打包自检失败 ${fail} 条`);
// 服务还开着，得主动退
process.exit(fail ? 1 : 0);

function pathToFileURLSafe(p) {
  // 不引 node:url 是为了少一个到处都要处理的编码坑；Windows 路径统一成 file:///C:/...
  return 'file:///' + p.replace(/\\/g, '/');
}
