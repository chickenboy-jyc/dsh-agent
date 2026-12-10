#!/usr/bin/env node
// 体检灯板：把"该查什么"定成一张固定清单，每项一个灯。
//
// ── 为什么要做成"清单 + 灯"，而不是继续给一堆 findings ──────────────
//
// 之前的问题是：真实项目上跑出 498 条，人不会看完，等于没查。
// 而"哪里过了、哪里没过"是有限的十几个问题，一眼能看完。
// 灯板不替代明细，它回答的是**先看哪**。
//
// ── 灯的三态，以及为什么必须是三态 ──────────────────────────────────
//
//   绿 = 判据成立（这条真的通过了）
//   红 = 判据不成立（这条有问题）
//   灰 = **没法判**（没跑成 / 这项在这个目标上不适用 / 缺必要信息）
//
// 只做红绿是错的。因为"没查成"如果显示绿色，就等于把"没查"说成"没问题"——
// 这正是这台工具立的规矩，它自己不许破。灰色必须存在，而且必须写清为什么灰。
//
// ── 判据的可靠性也要标出来 ──────────────────────────────────────────
//
// 每项都带 `basis`：
//   absolute  → 客观定死，没有解释空间（critical 必须 0、文件存在不存在）
//   empirical → 阈值是我定的经验值，可调，理由写在卡片里
// 不标的话，读的人分不清"这是硬规矩"还是"这是他的偏好"。

import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ENGINE = process.env.SHIPCHECK_ROOT
  ? path.resolve(process.env.SHIPCHECK_ROOT)
  : path.resolve(HERE, '../engine');

const args = process.argv.slice(2);
// 参数解析自己写，是因为这里踩过一个坑：`--html` 后面跟输出路径，
// 而"目标目录"是靠"第一个不以 -- 开头的参数"猜的 —— 于是 `--html out/r.html target`
// 会把输出路径当成目标扫描，`--html` 不带值直接把 undefined 喂给 path.resolve 崩掉。
// 所以：认得出的旗标才收，认不出的直接报错（静默忽略未知参数 = 用户以为改了，其实没改）。
const VALUE_FLAGS = new Set(['--html']);
let htmlOut = null;
const positional = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--json') continue;
  if (VALUE_FLAGS.has(a)) {
    const next = args[i + 1];
    if (next && !next.startsWith('--') && /\.html?$/i.test(next)) {
      htmlOut = path.resolve(next);
      i++;
    } else {
      htmlOut = path.resolve('checkup-report.html');   // 不带值就用默认名
    }
    continue;
  }
  if (a.startsWith('--')) {
    console.error(`未知参数：${a}\n可用：--json / --html [输出.html] / <目标目录>`);
    process.exit(64);
  }
  positional.push(a);
}
const target = path.resolve(positional[0] || '.');
const asJson = args.includes('--json');

// ─────────────────────────── 上下文收集 ───────────────────────────
//
// 所有判据都从这里拿数据，不许各自去猜。
// 每一样都要能说明"我是怎么知道的"，否则灯就是黑箱。

async function collectContext(root) {
  const { scan, buildBaseline } = await import(pathToFileURL(path.join(ENGINE, 'lib', 'engine.mjs')).href);

  // 1) 代码扫描（自研 5 条）
  let scanRes = null, scanErr = null;
  try {
    scanRes = await scan([root], {});
  } catch (e) {
    scanErr = e.message;
  }

  // 2) 规模：文件数 / 行数（密度判据的分母，必须真数出来）
  let files = [], totalLines = 0;
  if (scanRes) {
    files = scanRes.files || [];
    for (const f of files) {
      try { totalLines += fs.readFileSync(f, 'utf8').split('\n').length; } catch { /* 读不了就不计 */ }
    }
  }

  // 3) 外部检查器（可能没装，那这项就是灰）
  let ext = null;
  try {
    const { runExternal } = await import(pathToFileURL(path.join(ENGINE, 'lib', 'external.mjs')).href);
    ext = runExternal('oxlint', root);
  } catch (e) {
    ext = { ok: false, reason: e.message };
  }

  // 4) 工程信息：git / 依赖 / 测试 / CI
  const has = (p) => fs.existsSync(path.join(root, p));
  const gitDir = findUp(root, '.git');
  const pkgPath = findUp(root, 'package.json');
  let pkg = null;
  try { pkg = pkgPath ? JSON.parse(fs.readFileSync(pkgPath, 'utf8')) : null; } catch { pkg = null; }

  return {
    root, scanRes, scanErr, files, totalLines, ext,
    gitRoot: gitDir ? path.dirname(gitDir) : null,
    pkg, pkgPath,
    has,
  };
}

function findUp(start, name) {
  let cur = path.resolve(start);
  for (let i = 0; i < 12; i++) {
    const p = path.join(cur, name);
    if (fs.existsSync(p)) return p;
    const up = path.dirname(cur);
    if (up === cur) break;
    cur = up;
  }
  return null;
}

// git 是否跟踪了某个模式的文件。没有 git 就返回 null（= 判不了）
function gitTracks(repoRoot, pattern) {
  try {
    // 这里必须用 import 进来的 execFileSync，不能 require ——
    // 这是个 .mjs，require 不存在。第一版写成 require，结果每一类都抛
    // "git 命令执行失败"，灯显示灰 —— 看起来像"环境问题"，实际是我代码写错。
    // 幸好灰色不许当通过，如果是红色/绿色就会被掩盖。
    const out = execFileSync('git', ['-C', repoRoot, 'ls-files', pattern], {
      encoding: 'utf8', timeout: 20_000, stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out.split('\n').filter(Boolean);
  } catch {
    return null;
  }
}

// ─────────────────────────── 检查清单 ───────────────────────────
//
// 定这张表的依据（用户问"会检查哪些地方"，答案就是这张表）：
//
// 一、会不会崩：能静态证明的必崩/数据丢失。这几项没有阈值，必须是 0。
// 二、出事看不看得见：失败有没有留痕。这项决定"线上出事能不能查"。
// 三、能不能维护：规模、测试、依赖、凭据。这项决定"三个月后还敢不敢改"。
//
// 为什么不把"代码风格"放进来：风格不影响能不能上线，放进来会把灯板变成
// 又一个没人看的清单。风格交给外部检查器，只取它的 error 级。

const CHECKS = [
  // ===== 一、会不会崩 =====
  {
    id: 'type_crash',
    group: '会不会崩',
    title: '没有"静态可证必崩"的类型误用',
    basis: 'absolute',
    rule: '严重度 critical 的 type-misuse 条数必须为 0。这类问题的定义是：变量被当成它不可能是的类型用，运行到这行必抛 TypeError',
    judge: (c) => {
      if (!c.scanRes) return { state: 'gray', why: `扫描没跑成：${c.scanErr}` };
      const list = c.scanRes.all.filter(f => f.rule === 'type-misuse' && f.severity === 'critical');
      return list.length === 0
        ? { state: 'green', detail: `0 条（扫了 ${c.files.length} 个文件）` }
        : { state: 'red', detail: `${list.length} 条`, evidence: list.slice(0, 5) };
    },
  },
  {
    id: 'data_loss',
    group: '会不会崩',
    title: '没有"读失败当空、覆盖写回"的数据丢失',
    basis: 'absolute',
    rule: '严重度 critical 的 silent-catch 条数必须为 0。这类问题的形态是：读配置/数据失败 → 被兜成一个空值 → 又把空值写回同一个路径，原有内容被静默覆盖',
    judge: (c) => {
      if (!c.scanRes) return { state: 'gray', why: `扫描没跑成：${c.scanErr}` };
      const list = c.scanRes.all.filter(f => f.rule === 'silent-catch' && f.severity === 'critical');
      return list.length === 0
        ? { state: 'green', detail: '0 条' }
        : { state: 'red', detail: `${list.length} 条`, evidence: list.slice(0, 5) };
    },
  },
  {
    id: 'lint_error',
    group: '会不会崩',
    title: '外部检查器没有 error 级问题',
    basis: 'absolute',
    rule: 'oxlint/eslint 报出的 error 级（不是 warning）必须为 0。warning 不计入这一项——绝大多数 warning 是风格约定',
    judge: (c) => {
      if (!c.ext || !c.ext.ok) {
        return { state: 'gray', why: `外部检查器没跑成：${(c.ext && c.ext.reason) || '未知原因'}。**这不是通过，是没查**` };
      }
      const errors = (c.ext.diagnostics || []).filter(d => d.severity === 'high');
      return errors.length === 0
        ? { state: 'green', detail: `0 条 error（${c.ext.scannedFiles} 个文件 / ${c.ext.rulesLoaded} 条规则，另有 ${(c.ext.diagnostics || []).length} 条 warning 不计）` }
        : { state: 'red', detail: `${errors.length} 条 error`, evidence: errors.slice(0, 5) };
    },
  },

  // ===== 二、出事看不看得见 =====
  {
    id: 'silent_density',
    group: '出事看得见吗',
    title: '静默失败密度在阈值内',
    basis: 'empirical',
    rule: '严重度 high 的 silent-catch 条数 ÷ 千行 ≤ 1.5。**阈值 1.5 是我定的经验值**：实测两个目标——'
      + '本仓库 0.88（24 文件 / 6.8 千行，逐条核过，多数是刻意的兜底）、'
      + '一个真实 Electron 项目 2.78（65 文件 / 56 千行，抽样确认是真的失败不留痕）。'
      + '所以 1.5 大致是"偶发"和"成片"之间的分界。它可调，但调之前请先看抽样',
    judge: (c) => {
      if (!c.scanRes) return { state: 'gray', why: `扫描没跑成：${c.scanErr}` };
      if (!c.totalLines) return { state: 'gray', why: '数不出总行数（读不到文件）' };
      const hit = c.scanRes.all.filter(f => f.rule === 'silent-catch' && f.severity === 'high');
      const kloc = c.totalLines / 1000;
      const density = hit.length / kloc;
      const detail = `${hit.length} 条 / ${kloc.toFixed(1)} 千行 = ${density.toFixed(2)}（阈值 1.5）`;
      return density <= 1.5
        ? { state: 'green', detail }
        : { state: 'red', detail, evidence: hit.slice(0, 5) };
    },
  },
  {
    id: 'no_guard',
    group: '出事看得见吗',
    title: '外部调用后有校验',
    basis: 'absolute',
    rule: '严重度 high 的 no-guard 必须为 0。这类问题是：fetch / 读文件 / 调接口之后直接用返回值，没判断成功失败',
    judge: (c) => {
      if (!c.scanRes) return { state: 'gray', why: `扫描没跑成：${c.scanErr}` };
      const hit = c.scanRes.all.filter(f => f.rule === 'no-guard' && f.severity === 'high');
      return hit.length === 0
        ? { state: 'green', detail: '0 条' }
        : { state: 'red', detail: `${hit.length} 条`, evidence: hit.slice(0, 5) };
    },
  },
  {
    id: 'cache_ttl',
    group: '出事看得见吗',
    title: '没有无界缓存',
    basis: 'absolute',
    rule: 'unbounded-cache 必须为 0。模块级 Map/Set/数组缓存如果没有上限或淘汰，会无限增长并且可能永远是旧数据',
    judge: (c) => {
      if (!c.scanRes) return { state: 'gray', why: `扫描没跑成：${c.scanErr}` };
      const hit = c.scanRes.all.filter(f => f.rule === 'unbounded-cache');
      return hit.length === 0
        ? { state: 'green', detail: '0 条' }
        : { state: 'red', detail: `${hit.length} 条`, evidence: hit.slice(0, 5) };
    },
  },

  // ===== 三、能不能维护 =====
  {
    id: 'huge_function',
    group: '能不能维护',
    title: '没有超 1000 行的函数',
    basis: 'empirical',
    rule: '严重度 high 的 runaway-function 必须为 0（该规则在函数超 1000 行时才给 high）。'
      + '1000 行是业界常用的"这已经没法靠读代码验证"的分界线，不是硬规矩',
    judge: (c) => {
      if (!c.scanRes) return { state: 'gray', why: `扫描没跑成：${c.scanErr}` };
      const hit = c.scanRes.all.filter(f => f.rule === 'runaway-function' && f.severity === 'high');
      return hit.length === 0
        ? { state: 'green', detail: '0 个' }
        : { state: 'red', detail: `${hit.length} 个函数超 1000 行`, evidence: hit.slice(0, 5) };
    },
  },
  {
    id: 'has_test',
    group: '能不能维护',
    title: '有自动化测试，说得清怎么跑',
    basis: 'absolute',
    rule: '满足任一即通过：① 有 *.test.* / *.spec.* 文件或 test/ 目录；② package.json 里有可跑的检查脚本（test / selftest / verify / check，且不是占位值）。'
      + '为什么把 selftest 也算：判据第一版只认 `test` 这个名字，于是本仓库（有 163 条断言的 selftest）被判红 —— '
      + '那是**判据窄了，不是没测试**。但另一半也不能装看不见：既然业界习惯 `npm test`，就该真的提供一个 test 别名，别让人猜',
    judge: (c) => {
      const scripts0 = (c.pkg && c.pkg.scripts) || {};
      if (!c.pkg && c.files.length === 0) return { state: 'gray', why: '既没有 package.json 也没扫到文件，判不了' };
      const testFiles = c.files.filter(f => /[.\-_](test|spec)\.[cm]?js$|[\\/](test|tests|__tests__)[\\/]/.test(f));
      const runnable = Object.entries(scripts0)
        .filter(([k, v]) => /^(test|selftest|verify|check)$/.test(k) && v && !/no test specified|exit 1/i.test(v));
      if (testFiles.length || runnable.length) {
        const parts = [];
        if (testFiles.length) parts.push(`${testFiles.length} 个测试文件`);
        if (runnable.length) parts.push(`可跑脚本：${runnable.map(([k, v]) => `${k}=${v}`).join('；')}`);
        return { state: 'green', detail: parts.join(' · ') };
      }
      if (!c.pkg) return { state: 'gray', why: '这个目标不是 Node 项目（没有 package.json），无法判断测试该放哪' };
      return { state: 'red', detail: '没有测试文件，也没有可一键跑的检查脚本' };
    },
  },
  {
    id: 'lockfile',
    group: '能不能维护',
    title: '依赖可复现（有锁文件）',
    basis: 'absolute',
    rule: '**有第三方依赖时**必须有锁文件（package-lock.json / yarn.lock / pnpm-lock.yaml）。'
      + '零依赖项目不要求 —— 没有依赖就没有"版本漂移"这回事，硬要求只会让人为了消灯去加一个空锁文件。'
      + '没有 package.json = 不适用',
    judge: (c) => {
      if (!c.pkg) return { state: 'gray', why: '没有 package.json，这一项不适用' };
      const deps = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']
        .reduce((n, k) => n + Object.keys(c.pkg[k] || {}).length, 0);
      if (deps === 0) return { state: 'green', detail: '零依赖，无需锁文件' };
      const locks = ['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'npm-shrinkwrap.json']
        .filter(n => fs.existsSync(path.join(path.dirname(c.pkgPath), n)));
      return locks.length
        ? { state: 'green', detail: `${deps} 个依赖，锁文件：${locks.join(', ')}` }
        : { state: 'red', detail: `${deps} 个依赖但没有锁文件 —— 别人装出来的版本可能和你不一样` };
    },
  },
  {
    id: 'no_secret_commit',
    group: '能不能维护',
    title: '敏感文件没有被提交',
    basis: 'absolute',
    rule: '.env / node_modules / 构建产物不许出现在 git 跟踪列表里。没有 git 仓库 = 不适用（判不了，不算通过）',
    judge: (c) => {
      if (!c.gitRoot) return { state: 'gray', why: '这里不是 git 仓库，判不了"有没有被提交"' };
      const bad = [];
      for (const pat of ['.env', '*.pem', '*.key', 'node_modules', 'dist', 'build']) {
        const tracked = gitTracks(c.gitRoot, pat);
        if (tracked === null) return { state: 'gray', why: 'git 命令执行失败，判不了' };
        if (tracked.length) bad.push(`${pat}（${tracked.length} 个）`);
      }
      return bad.length === 0
        ? { state: 'green', detail: '未发现敏感文件被跟踪' }
        : { state: 'red', detail: `被提交了：${bad.join('、')}` };
    },
  },
  {
    id: 'no_hardcoded_secret',
    group: '能不能维护',
    title: '没有硬编码的密钥',
    basis: 'absolute',
    rule: '只认四种**形态可证**的东西：① `sk-` 这类厂商前缀 + 20 位以上字面量；'
      + '② PEM 私钥头；③ 带账号密码的连接串（`scheme://user:pass@host`）；④ `apiKey/secret/password/apikey` 后直接跟 16 位以上字面量。'
      + '**不认裸 `token:`** —— 实测在一个真实项目上，`token: \'no-usable-amendment\'` 这种描述性字段值被误判成密钥，'
      + '而那个仓库里根本没有密钥。判据宁可窄：窄了会漏，漏了至少不制造假警报；宽了会让人直接不信这一项。'
      + '**注释行不扫** —— 注释里举的例子（`value: \'sk-abcdef...\'`）是文档，不是凭据。'
      + '**连接串两边同时是占位符才跳过**（`user:pass`、`username:password`）—— 文档和模板里全是这种写法；'
      + '单边是占位符照样报，因为真事故里的账号常常就是 `root`/`admin` 这种默认名。',
    judge: (c) => {
      if (!c.files.length) return { state: 'gray', why: '没有可扫的文件' };
      // 连接串单独处理：要能把 `user:pass@host` 这种**文档占位符**和真凭据分开。
      // 只按"两边同时是占位符"才跳过 —— 单边是占位符照样报，因为 `root:hunter2@` 这种
      // 真事故里账号常常就是默认名，只看账号就漏了。
      const PLACEHOLDER = new Set([
        'user', 'username', 'user_name', 'usr', 'your_user', 'youruser', 'name', 'account', 'account_name',
        'pass', 'password', 'passwd', 'pwd', 'secret', 'your_password', 'yourpassword', 'changeme', 'change_me',
        'host', 'hostname', 'your_host', 'xxx', 'yyy', 'zzz', 'foo', 'bar', 'baz', 'abc', 'test', 'example',
      ]);
      const CONN = /\b[a-z][a-z0-9+.-]*:\/\/([^\s:@/]{1,64}):([^\s@/]{1,64})@/g;
      const connHit = (line) => {
        CONN.lastIndex = 0;
        let m;
        while ((m = CONN.exec(line)) !== null) {
          const [u, p] = [m[1].toLowerCase(), m[2].toLowerCase()];
          if (PLACEHOLDER.has(u) && PLACEHOLDER.has(p)) continue;   // 文档里的写法
          return true;
        }
        return false;
      };
      const RES = [
        { re: /\bsk-[A-Za-z0-9]{20,}/, what: '厂商密钥前缀' },
        { re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/, what: '私钥正文' },
        { test: connHit, what: '连接串含账号密码' },
        { re: /\b(api[_-]?key|apikey|secret|password|passwd)\s*[:=]\s*['"][A-Za-z0-9_\-.]{16,}['"]/i, what: '密钥字段直接赋值' },
      ];
      const hits = [];
      for (const f of c.files) {
        let src;
        try { src = fs.readFileSync(f, 'utf8'); } catch { continue; }
        src.split('\n').forEach((line, i) => {
          // 注释行跳过：`// { value: 'sk-abc...' }` 是文档里的示例，不是真凭据。
          // 这一条是被自己的灯板打红之后加的 —— 当时那个"命中"就在一段解释性注释里。
          const trimmed = line.trim();
          if (/^(\/\/|\*|\/\*|#|--)/.test(trimmed)) return;
          for (const { re, test, what } of RES) {
            if (test ? test(line) : re.test(line)) {
              hits.push({ file: f, line: i + 1, message: `疑似硬编码${what}` });
              break;
            }
          }
        });
      }
      return hits.length === 0
        ? { state: 'green', detail: `扫了 ${c.files.length} 个文件（不含注释行）` }
        : { state: 'red', detail: `${hits.length} 处`, evidence: hits.slice(0, 5) };
    },
  },
  {
    id: 'has_ci',
    group: '能不能维护',
    title: '有 CI 或一键体检脚本',
    basis: 'absolute',
    rule: '有 .github/workflows/*.yml，或者 package.json 里有 lint/test/check 这类可一键跑的脚本。都没有 = 红',
    judge: (c) => {
      const wf = path.join(c.root, '.github', 'workflows');
      let wfFiles = [];
      try { wfFiles = fs.readdirSync(wf).filter(f => /\.ya?ml$/.test(f)); } catch { /* 没有这个目录 */ }
      const scripts = (c.pkg && c.pkg.scripts) || {};
      const oneShot = Object.keys(scripts).filter(k => /^(lint|test|check|verify|ci)$/.test(k));
      if (wfFiles.length || oneShot.length) {
        return { state: 'green', detail: [wfFiles.length ? `workflows: ${wfFiles.join(', ')}` : null, oneShot.length ? `脚本: ${oneShot.join(', ')}` : null].filter(Boolean).join('；') };
      }
      if (!c.pkg && !fs.existsSync(path.join(c.root, '.git'))) {
        return { state: 'gray', why: '既不是 git 仓库也没有 package.json，判不了 CI 该放哪' };
      }
      return { state: 'red', detail: '没有 CI 配置，也没有可一键跑的检查脚本 —— 现在的检查全靠人记得手动跑' };
    },
  },
];

// ─────────────────────────── 执行 ───────────────────────────

const ctx = await collectContext(target);

if (ctx.files.length === 0 && ctx.scanErr) {
  console.error(`扫描没跑成：${ctx.scanErr}`);
  process.exit(2);
}

const results = CHECKS.map(chk => {
  let r;
  try {
    r = chk.judge(ctx) || { state: 'gray', why: '判据没有返回结果（这是代码 bug）' };
  } catch (e) {
    // 判据自己崩了 → 灰，不许当绿，也不许当红
    r = { state: 'gray', why: `判据执行出错：${e.message}` };
  }
  return {
    id: chk.id, group: chk.group, title: chk.title, basis: chk.basis, rule: chk.rule,
    ...r,
  };
});

const tally = {
  green: results.filter(r => r.state === 'green').length,
  red: results.filter(r => r.state === 'red').length,
  gray: results.filter(r => r.state === 'gray').length,
};

const payload = {
  target,
  generatedAt: new Date().toISOString(),
  scale: { files: ctx.files.length, lines: ctx.totalLines },
  tally,
  results,
};

// 三态的图标与文字。必须声明在 renderHtml 被调用之前 —— 这里踩过 TDZ：
// html 落盘挪到前面之后，renderHtml 里引用的 LABEL 还是 const 未初始化，直接崩。
const ICON = { green: '●', red: '○', gray: '◌' };
const LABEL = { green: '通过', red: '不通过', gray: '没查成' };

// 灯板落盘要在 --json 早退之前做，否则 `--json --html` 就悄悄不写文件了。
if (htmlOut) {
  try {
    // 输出目录不存在就建。这一条是"从远端 clone 复验"时才暴露的：
    // 本地能跑，是因为 out/ 这个目录早就存在（而且被 gitignore 了），
    // clone 下来没有这个目录 —— 于是"在我机器上没问题"。
    fs.mkdirSync(path.dirname(htmlOut), { recursive: true });
    fs.writeFileSync(htmlOut, renderHtml(payload), 'utf8');
    if (!asJson) console.log(`灯板已写出：${htmlOut}`);
  } catch (e) {
    // 写不出去就必须吵。悄悄失败的话，人会以为灯板在那儿，实际什么都没有。
    console.error(`灯板写不出来：${htmlOut}\n${e.message}`);
    process.exit(74);
  }
}

// 退出码：红 > 灰 > 绿。
// 灰排在绿前面是刻意的：只要有"没查成"，就不能当"通过"退出 0。
// 而且必须先无条件赋给 process.exitCode —— 只在 --json 分支里 exit 的话，
// 人在终端跑看到一片红、在 CI 里拿到 0，"退出码"就又成了假信号。
const exitCode = tally.red ? 1 : (tally.gray ? 2 : 0);
process.exitCode = exitCode;

if (asJson) {
  console.log(JSON.stringify(payload, null, 2));
  process.exit(exitCode);
}

// 终端渲染
console.log(`目标 ${target}`);
console.log(`规模 ${payload.scale.files} 个文件 / ${(payload.scale.lines / 1000).toFixed(1)} 千行`);
console.log('');

let lastGroup = null;
for (const r of results) {
  if (r.group !== lastGroup) {
    console.log(`【${r.group}】`);
    lastGroup = r.group;
  }
  const mark = r.state === 'green' ? '\x1b[32m●\x1b[0m'
    : r.state === 'red' ? '\x1b[31m○\x1b[0m' : '\x1b[90m◌\x1b[0m';
  console.log(`  ${mark} ${r.title}  ${r.detail || ''}`);
  if (r.state === 'gray') console.log(`      ${r.why}`);
  if (r.state === 'red') {
    if (r.detail) console.log(`      ${r.why || ''}`);
  }
  console.log(`      判据：${r.basis === 'absolute' ? '客观' : '经验阈值'} — ${r.rule.split('。')[0]}`);
  for (const e of (r.evidence || [])) {
    const rel = e.file ? path.relative(target, e.file) || path.basename(e.file) : '?';
    console.log(`      · ${rel}:${e.line} ${String(e.message || '').slice(0, 60)}`);
  }
  console.log('');
}

console.log(`通过 ${tally.green} / 不通过 ${tally.red} / 没查成 ${tally.gray}`);
if (tally.gray) console.log('**"没查成"不是通过，它需要人去处理，不计入绿灯。**');
console.log('');

function renderHtml(p) {
  const color = { green: '#1a7f37', red: '#c62828', gray: '#9e9e9e' };
  const bg = { green: '#e8f5e9', red: '#fdecea', gray: '#f2f2f2' };
  const groups = [...new Set(p.results.map(r => r.group))];
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[m]));

  const card = (r) => {
    // 红的证据必须露在外面 —— 折叠起来等于让人多点一次才知道哪里出事。
    const evs = (r.evidence || []).length
      ? `<div class="evs">${r.evidence.map(e => `<div class="ev" title="${esc(e.file || '')}">${esc(path.basename(e.file || ''))}:${esc(e.line)} ${esc(e.message || '')}</div>`).join('')}</div>`
      : '';
    const lines = [r.detail, r.why].filter(Boolean);
    return `
    <div class="card" style="border-left:4px solid ${color[r.state]};background:${bg[r.state]}">
      <div class="row">
        <span class="dot" style="background:${color[r.state]}"></span>
        <span class="title">${esc(r.title)}</span>
        <span class="tag" style="color:${color[r.state]}">${esc(LABEL[r.state])}</span>
      </div>
      ${lines.map(l => `<div class="detail">${esc(l)}</div>`).join('')}
      ${evs}
      <details>
        <summary>判据（${r.basis === 'absolute' ? '客观' : '经验阈值'}）</summary>
        <div class="rule">${esc(r.rule)}</div>
      </details>
    </div>`;
  };

  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<title>体检灯板 · ${esc(path.basename(p.target))}</title>
<style>
  :root{--ink:#1d1d1f;--sub:#6e6e73;--line:#e5e5e7;--bg:#fff}
  *{box-sizing:border-box}
  body{margin:0;padding:32px 20px 64px;background:var(--bg);color:var(--ink);
       font:15px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif}
  .wrap{max-width:860px;margin:0 auto}
  h1{font-size:22px;font-weight:600;margin:0 0 6px;letter-spacing:-.01em}
  .meta{color:var(--sub);font-size:13px;margin-bottom:24px}
  .tally{display:flex;gap:10px;margin-bottom:28px;flex-wrap:wrap}
  .pill{padding:10px 18px;border-radius:12px;font-size:14px;font-weight:500}
  h2{font-size:14px;font-weight:600;color:var(--sub);margin:28px 0 12px;letter-spacing:.02em}
  .card{border-radius:12px;padding:14px 16px;margin-bottom:10px}
  .row{display:flex;align-items:center;gap:10px}
  .dot{width:10px;height:10px;border-radius:50%;flex:none}
  .title{font-weight:550;flex:1}
  .tag{font-size:12px;font-weight:600;flex:none}
  .detail{color:var(--sub);font-size:13px;margin:6px 0 0 20px;word-break:break-word}
  details{margin:8px 0 0 20px}
  summary{font-size:12px;color:var(--sub);cursor:pointer;list-style:none}
  summary::-webkit-details-marker{display:none}
  summary:before{content:"▸ ";display:inline-block;transition:transform .15s}
  details[open] summary:before{transform:rotate(90deg)}
  .rule{font-size:12.5px;color:var(--sub);margin-top:8px;padding:10px 12px;background:rgba(0,0,0,.03);border-radius:8px;white-space:pre-wrap}
  .evs{margin:8px 0 0 20px}
  .ev{font:12px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--sub);margin-top:4px;word-break:break-all}
  .foot{color:var(--sub);font-size:12.5px;margin-top:28px;padding-top:16px;border-top:1px solid var(--line)}
</style></head><body><div class="wrap">
  <h1>体检灯板</h1>
  <div class="meta">${esc(p.target)}<br>${esc(p.scale.files)} 个文件 / ${(p.scale.lines / 1000).toFixed(1)} 千行 · ${esc(p.generatedAt.replace('T', ' ').slice(0, 19))}</div>
  <div class="tally">
    <span class="pill" style="background:${bg.green};color:${color.green}">通过 ${p.tally.green}</span>
    <span class="pill" style="background:${bg.red};color:${color.red}">不通过 ${p.tally.red}</span>
    <span class="pill" style="background:${bg.gray};color:${color.gray}">没查成 ${p.tally.gray}</span>
  </div>
  ${groups.map(g => `<h2>${esc(g)}</h2>${p.results.filter(r => r.group === g).map(card).join('')}`).join('')}
  <div class="foot">
    「没查成」不是通过 —— 它表示这一项在这个目标上判不了（工具没装 / 不是 git 仓库 / 缺必要信息），需要人去处理。<br>
    「经验阈值」那几项的数值是可调的，调之前请先看抽样，别为了让灯变绿去改阈值。
  </div>
</div></body></html>`;
}
