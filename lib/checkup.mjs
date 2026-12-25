// 体检判据：把"该查什么"定成一张固定清单，每项一个灯。
//
// 这个文件是**判据的唯一定义处**。命令行（bin/checkup.mjs）和页面（bin/server.mjs）
// 都从这里拿结论。抽出来的原因很具体：
//
//   之前判据只活在 CLI 里，页面要显示灯就只能调 CLI 子进程、解析它的输出。
//   而 CLI 的输出是给人看的（有颜色控制字符、有缩进），一旦某天格式化改了，
//   解析就静默失效 —— 页面显示"暂时没有灯"，看着像功能没做，实际是解析断了。
//   两套结论比没有结论更糟：不知道该信哪个。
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
// 只做红绿是错的。因为"不确定因素"如果显示绿色，就等于把"没查"说成"没问题"——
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
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
// 第 13 盏灯（page_leak）要按**同一套口径**统计"注释多少段、几段带内部信息"。
// 规则文件本身导出 pageComments / classifyComment / CAT_LABEL —— 判据只写一份，
// 灯板和规则各抄一份的话，迟早会出现"规则报 3 条，灯板说 2 段"这种自己打自己。
import { pageComments, classifyComment, CAT_LABEL } from '../engine/rules/page-leak.mjs';

const HERE = import.meta.dirname;
// 引擎就在仓库里（engine/）。2026-12-18 原 shipcheck 仓库并进来之后，
// 这里不再有"另一份引擎"可以指 —— 灯板和扫描器（bin/shipcheck.mjs）走同一份。
export const ENGINE = path.resolve(HERE, '..', 'engine');

// 三态的图标与文字。CLI 的终端渲染和 HTML 渲染都用它，
// 放一个地方就不会出现"终端说通过、网页说没通过"。
//
// 灰这一档原来叫「没查成」。2026-12-18 改叫「不确定因素」：
//   · 实测反馈这个词带误导 —— 读的人会把它当成「工具坏了」（于是无视它），
//     或者当成「没问题」（于是当成通过）。两种都错。
//   · 它真正的意思是「**结论不确定**」：这一项在这一次目标上没被判定。
//   · 既然是"不确定"而不是"没查"，就必须给一条**口径**（gauge）：
//     这项到底怎么算才算过 / 算不过，写成谁都能照着自证的样子
//     （读哪个文件、跑哪条命令、数什么）—— 人或者 agent 照着做一遍，
//     就能把它从"不确定"变成"通过 / 不通过"。口径写在每个灰结果的 gauge 字段。
export const ICON = { green: '●', red: '○', gray: '◌' };
export const LABEL = { green: '通过', red: '不通过', gray: '不确定因素' };

// 每个灰结果都要带的「口径」。结构固定两段：
//   「口径：<这一项怎么算>。自证：<照着做什么就能给出确定结论>。」
// 自测会断言：每个灰都必须有 gauge 且两段都在（空灰 = 黑箱）。
const G = {
  scanFail: (err) => `口径：这一项只看扫描器认得的源文件（.js/.ts/.mjs/.cjs/.jsx/.tsx/.html/.vue），扫描没跑成 = 没看，不是通过。自证：确认目录存在且没写错，重跑 \`node bin/checkup.mjs <目录>\`；还失败就看它报的错。原因：${err}`,
  lint: '口径：只数 oxlint / eslint 的 error 级（warning 不计），且必须真的扫到 ≥1 个可 lint 的文件（.js/.ts 这类；HTML 里的内联 <script> 不算，放在 .gitignore 里的目录也不算）。自证：在目标目录跑 `npx oxlint <目录>`，看 number_of_files 和 errors 两个数；number_of_files=0 → 先确认有没有 .js/.ts 文件、是不是被 .gitignore 挡了，没有就把内联脚本拆成 .js 再跑。',
  density: '口径：密度 = high 级 silent-catch 条数 ÷ 千行有效代码（屏蔽注释后的非空行）；分母数不出来就没法算，不是 0。自证：`node bin/checkup.mjs <目录> --json` 看 scale.lines 是否 > 0；是 0 → 目录里没有可扫的源文件。',
  testNoPkgNoFile: '口径：满足任一即通过 —— ① 有 *.test.* / *.spec.* 文件或 test/ · tests/ · __tests__/ 目录；② package.json 的 scripts 里有 test / selftest / verify / check。自证：`ls` 这个目录（或 `find <目录> -name "*.test.*" -o -name "*.spec.*"`）；两样都没有 → 按「没有自动化测试」判红，不是不确定。',
  testNoPkg: '口径：不是 Node 项目就看 ①：目录里存在 *.test.* / *.spec.* 或 test/ · tests/ · __tests__/ 目录 → 通过；一个都没有 → 就是没有自动化测试（红），不是不确定。自证：`find <目录> -name "*.test.*" -o -name "*.spec.*" -o -type d -name test`。',
  lockNoPkg: '口径：先看有没有 package.json —— 没有 = 没有第三方依赖声明，本项不适用（不是通过）；有 → 数 dependencies / devDependencies 等是否 > 0，>0 就必须有 package-lock.json / yarn.lock / pnpm-lock.yaml / npm-shrinkwrap.json。自证：`cat package.json` 数依赖，`ls` 同目录看有没有锁文件。',
  secretNoGit: '口径：只有 git 仓库才判得了「有没有被提交」—— `git ls-files` 的输出里不许有 .env / *.pem / *.key / node_modules / dist / build。自证：`git -C <目录> rev-parse --is-inside-work-tree`；不是仓库 → 到仓库根再跑，或 `git init` 后 `git add -n .` 看会提交什么。',
  secretGitErr: '口径：同上 —— `git ls-files` 输出里不许有 .env / *.pem / *.key / node_modules / dist / build。自证：手动跑 `git -C <目录> ls-files`，在输出里搜这几个名字。',
  secretNoFiles: '口径：这一项扫的是扫描器认得的源文件（.js/.ts/...），0 个文件 = 没东西可扫；扫的时候只看文本里的四种可证形态（sk- 前缀 / PEM 私钥头 / 带账号密码的连接串 / 密钥字段直接赋值）。自证：确认目录里有没有源文件；没有 → 换源码目录。',
  ciNoPkgNoGit: '口径：有 .github/workflows/*.yml，或 package.json 的 scripts 里有 lint / test / check / verify / ci → 通过；两样都没有 → 红。自证：`ls .github/workflows` + `cat package.json`。',
  noSource: '口径：这个工具只认 .js / .ts / .mjs / .cjs / .jsx / .tsx / .html / .vue 这几类后缀；目标不是这些语言 → 换工具，不是没通过。自证：`ls` 目录确认有没有这几类文件。',
  ruleCrash: (rule, n) => `口径：规则 \`${rule}\` 在 ${n} 个文件上抛错，那几个文件这一项没看 → 不能当通过；其他文件不受影响。自证：\`node bin/checkup.mjs <目录> --json\` 看 results 里这一项的 why；仍报错就是规则 bug。`,
  judgeCrash: '口径：这是工具自身出错（判据抛了 / 没返回结果），不是被测代码有问题。自证：重跑 `node bin/checkup.mjs <目录> --json` 看 why；还报错就是判据 bug，把 why 原文贴出来。',
  noCtx: '口径：连上下文都没收齐（路径不存在 / 不可读），整排灯都没看。自证：`ls <路径>` 确认路径存在且可读，再跑一次。',
  pageLeak: '口径：这一项只查发给浏览器的那一层 —— .html / .htm / .vue 里的注释（HTML 注释 + 内联 <script> / <style> 里的注释）。'
    + '单独的 .js 分不清是发给浏览器的包还是后端代码，不查；图片 / CSS 外链文件 / 接口返回的 JSON 也不查。'
    + '自证：`node bin/checkup.mjs <目录> --json` 看 scale.files 里有没有 .html / .vue —— 一个都没有就是这个目录里没有页面，这一项不适用；'
    + '有页面还灰，看 results 里这一项的 why。（把页面单独拷出来跑 `node bin/checkup.mjs 那个.html` 也行）',
};

// 静默失败密度的阈值。只在这一处定义 —— 判据文案、比较逻辑、自测都引用它，
// 免得出现"文案说 2.2、代码比 1.5"这种自相矛盾（那种不一致最难发现，
// 因为灯亮着、字也对，只是互相打架）。
// 2.2 的来历见下面 silent_density 的 rule 文案。
export const DENSITY_MAX = 2.2;

// ─────────────────────────── 上下文收集 ───────────────────────────
//
// 所有判据都从这里拿数据，不许各自去猜。
// 每一样都要能说明"我是怎么知道的"，否则灯就是黑箱。

async function collectContext(root, opts = {}) {
  const engine = await import(pathToFileURL(path.join(ENGINE, 'lib', 'engine.mjs')).href);
  const { scan, SOURCE_EXTS } = engine;

  // 1) 代码扫描（自研 5 条）
  //
  // baseline 必须传下去。不传的后果实测：真实老项目 douya 一次报 498 条，
  // 全量倒出来给人看 → 人看三次就不看了 → 工具被弃用。
  // 而"只报新增"这个用法是它自己发明的（engine 早就支持），
  // README 里也写着"引擎层已支持，但 CLI 没接" —— 自己发明的东西自己没接上。
  let scanRes = null, scanErr = null;
  try {
    // maxBytes 要透下去：引擎默认 4MB（见 engine/lib/engine.mjs 那段），
    // 上游想放宽/收紧的时候不该只能改引擎源码。
    const scanOpts = {};
    if (opts.baseline) scanOpts.baseline = opts.baseline;
    if (opts.maxBytes) scanOpts.maxBytes = opts.maxBytes;
    scanRes = await scan([root], scanOpts);
  } catch (e) {
    scanErr = e.message;
  }

  // 用了基线，判灯就必须只看"新增"。
  //
  // 这一行是补一个真实的断链（2026-12-11 实测出来的）：引擎早就把压掉的结果
  // 分成 `all`（全量）和 `findings`（只新增），但灯板的每一条判据读的都是
  // `c.scanRes.all`。于是出现这种自相矛盾的输出：
  //
  //   基线 压掉 3 条已知问题，本次只看新增（0 条）
  //   通过 10 / 不通过 2 / 不确定因素 0        ← 已知问题照样把灯判红
  //
  // 上面一行说"这次没有新增"，下面两盏灯红着 —— 人只会认为工具在乱报。
  // 这跟 `setDot` 那次是同一个毛病：**数据层说了一句话，展示层替它说了另一句**。
  //
  // 所以把 `all` 换成压过的集合，判据一行都不用改。原始全量留在 `allRaw` 里，
  // 谁要统计"一共多少问题"（比如给人看的历史规模）从那里取。
  if (scanRes && Array.isArray(scanRes.findings) && opts.baseline) {
    scanRes.allRaw = scanRes.all;
    scanRes.all = scanRes.findings;
  }

  // 2) 规模：文件数 / 行数
  //
  // 这里要区分两个数，混用会出事：
  //   totalLines —— 文件总行数。给人看"这个工程多大"，注释也算，这是对的。
  //   codeLines  —— 有效代码行（屏蔽注释后的非空行）。**密度判据的分母只能用这个**。
  //
  // 原来这里只有 totalLines，而密度判据直接拿它当分母。实测代价（2026-12-11）：
  // 同一段代码追加 950 行注释，密度从 83.33 掉到 1.04，红变绿。
  // 而引擎扫描时**早就顺手算了** codeLines（fileMeta），注释还写着
  // "密度判据的分母必须用它，不能用文件总行数" —— 灯板却没接，自己另数了一遍。
  // 同一个概念两套口径，就是这类错误的温床。
  let files = [], totalLines = 0, codeLines = 0;
  if (scanRes) {
    files = scanRes.files || [];
    for (const f of files) {
      try { totalLines += fs.readFileSync(f, 'utf8').split('\n').length; } catch { /* 读不了就不计 */ }
    }
    codeLines = (scanRes.fileMeta || []).reduce((s, m) => s + (m.codeLines || 0), 0);
  }

  // 3) 外部检查器（可能没装，那这项就是灰）
  let ext = null;
  try {
    const { runExternal } = await import(pathToFileURL(path.join(ENGINE, 'lib', 'external.mjs')).href);
    const { externalIgnoreGlobs } = await import(pathToFileURL(path.join(ENGINE, 'lib', 'engine.mjs')).href);
    // 忽略清单必须传。不传的后果实测（2026-12-11，一个真 Taro 项目）：
    //   不传 → 扫 36169 个文件、116925 条诊断，37 条 error **全部**落在 node_modules
    //   传了 → 扫 15 个文件、9 条诊断，0 条 error
    // 而灯板标题写的是"你的项目没有 error 级问题"—— 扫 npm 包得出的结论，
    // 人会去改自己的代码。这比"不确定因素"更坏：它给了一个指向错误方向的确定答案。
    ext = runExternal('oxlint', root, { ignoreGlobs: externalIgnoreGlobs() });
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
    root, scanRes, scanErr, files, totalLines, codeLines, ext,
    // 被引擎跳过的文件必须跟着上下文走。
    //
    // 这一行补的是一个真实断链（2026-12-24 实测，AIkefu 的 ai-guide.js 2.5MB>2MB）：
    // 引擎那边把跳过写进了 scanRes.skipped（理由也写了："单文件 2.5MB，超过 2.0MB 上限"），
    // 可灯板一条都不读 —— 于是屏幕上是"规模 0 个文件 / 0.0 千行 · 11 项不确定因素"，
    // 结论句还解释成"这个工具只认 js/ts/html 后缀，也许你给的是 Python 项目"。
    // 数据层说了"我跳过了两个文件"，展示层替它说了"这里没有源码"。
    skipped: scanRes ? (scanRes.skipped || []) : [],
    // 基线信息要能传到灯板：拿它的人有权知道"这次结论里有多少条是被基线压掉的"。
    // 悄悄压掉 = 静默兜底，正是这个工具最讨厌的事。
    baselineInfo: scanRes ? scanRes.baselineInfo : null,
    // 认识的扩展名，跟着上下文走 —— 后置闸要用它写原因，
    // 而它只在 ENGINE 里定义一份（见 engine/lib/engine.mjs 的 SOURCE_EXTS）。
    sourceExts: SOURCE_EXTS || [],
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
      encoding: 'utf8', timeout: 20_000, stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { files: out.split('\n').filter(Boolean), error: null };
  } catch (e) {
    // ── 失败原因必须留住 ────────────────────────────────────────────
    //
    // 原来这里 catch 成 null，灯上只写"git 命令执行失败，判不了"。
    // 那句话等于没说：三种完全不同的病看起来一模一样 ——
    //   没装 git（这台机器的事）／ 不是仓库（这个目录的事）／
    //   dubious ownership（仓库属主不是当前用户，加 safe.directory 就好）
    // 而且实测就撞上了：从打包后的 exe 里 spawn 子进程被环境拒了，
    // 灯上只有"执行失败"四个字，等于把排查推给人。
    const stderr = String(e.stderr || '').trim().split('\n').filter(Boolean)[0] || '';
    const reason = e.code === 'ENOENT'
      ? '这台机器上没有 git（不是仓库的问题，装一个 git 就能判）'
      : stderr
        ? `git 说：${stderr.slice(0, 160)}`
        : `git 退出码 ${e.status}${e.signal ? `（signal ${e.signal}）` : ''}，且没有输出`;
    return { files: null, error: reason };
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
//
// ── gate：这盏灯依赖哪条规则的哪个档位 ──────────────────────────────
//
// 这个字段不是为了跑起来，是为了**能被对账**。它解决的问题是真实发生过的：
//
//   `no_guard` 那盏灯的判据要 `severity === 'high'`，而规则把 severity 写死 `'low'`
//   → high 恒为 0 → 这盏灯结构上永远绿。它不提供信息，却占掉一个"已检查"的位置。
//
// 光靠读代码发现不了这种错：两边各自都"对"，凑在一起才恒假。
// 而 gate 一写出来，自测就能问两个问题：
//   ① 这条规则存在吗？（拼错名字立刻暴露）
//   ② 这条规则**真的产得出**这个档位吗？（恒绿死灯当场现形）
// 第二个问题是关键：它不看代码怎么写，看规则在夹具上跑出来是什么。
//
// 没写 gate 的项（lint_error / has_test / lockfile / no_secret_commit /
// no_hardcoded_secret / has_ci）本来就不是"某条规则的某个档位"，它们查的是
// 外部检查器、文件存在性、git 跟踪列表 —— 别硬塞。

export const CHECKS = [
  // ===== 一、会不会崩 =====
  {
    id: 'type_crash',
    gate: { rule: 'type-misuse', severity: 'critical' },
    needsScan: true,
    group: '会不会崩',
    title: '没有"静态可证必崩"的类型误用',
    basis: 'absolute',
    rule: '严重度 critical 的 type-misuse 条数必须为 0。这类问题的定义是：变量被当成它不可能是的类型用，运行到这行必抛 TypeError',
    judge: (c) => {
      if (!c.scanRes) return { state: 'gray', why: `扫描没跑成：${c.scanErr}`, gauge: G.scanFail(c.scanErr) };
      const list = c.scanRes.all.filter(f => f.rule === 'type-misuse' && f.severity === 'critical');
      return list.length === 0
        ? { state: 'green', detail: `0 条（扫了 ${c.files.length} 个文件）` }
        : { state: 'red', detail: `${list.length} 条`, evidence: list.slice(0, 5) };
    },
  },
  {
    id: 'data_loss',
    gate: { rule: 'silent-catch', severity: 'critical' },
    needsScan: true,
    group: '会不会崩',
    title: '没有"读失败当空、覆盖写回"的数据丢失',
    basis: 'absolute',
    rule: '严重度 critical 的 silent-catch 条数必须为 0。这类问题的形态是：读配置/数据失败 → 被兜成一个空值 → 又把空值写回同一个路径，原有内容被静默覆盖',
    judge: (c) => {
      if (!c.scanRes) return { state: 'gray', why: `扫描没跑成：${c.scanErr}`, gauge: G.scanFail(c.scanErr) };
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
        return { state: 'gray', why: `外部检查器没跑成：${(c.ext && c.ext.reason) || '未知原因'}。**这不是通过，是没查**`, gauge: G.lint };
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
    gate: { rule: 'silent-catch', severity: 'high' },
    needsScan: true,
    group: '出事看得见吗',
    title: '静默失败密度在阈值内',
    basis: 'empirical',
    rule: '严重度 high 的 silent-catch 条数 ÷ 千行**有效代码** ≤ 2.2。'
      + '分母是屏蔽注释后的非空行，不含注释和空行（2026-12-11 才改的，之前用文件总行数）。'
      + '**为什么是 2.2**：这个阈值原来是 1.5，分母是文件总行数；换成有效代码行之后，'
      + '同一份代码的密度会整体抬高 —— 实测四个目标的放大倍数是 1.49x / 1.50x / 1.54x / 1.74x（典型 1.5x），'
      + '所以 1.5 × 1.5 ≈ 2.25，取 2.2 略保守。'
      + '换句话说：2.2 在新口径下，和原来的 1.5 在旧口径下是同一个意思。'
      + '**它仍然是经验值，不是定律**：原来的两个锚点是"本仓库 1.33（逐条核过，多数是刻意的兜底：'
      + '读不到日志文件、清理临时目录这类失败了也无所谓的地方）"和"一个真实 Electron 项目 2.78（抽样确认大部分是真的失败不留痕）"，'
      + '两者都按旧口径测得。它可调，但调之前请先看抽样，别为了让灯变绿去改数字',
    judge: (c) => {
      if (!c.scanRes) return { state: 'gray', why: `扫描没跑成：${c.scanErr}`, gauge: G.scanFail(c.scanErr) };
      // 分母只能用有效代码行。用文件总行数的话，加注释就能把密度稀释掉 ——
      // 实测同一段代码 +950 行注释：83.33 → 1.04，红变绿。见 collectContext 里的说明。
      if (!c.codeLines) {
        return {
          state: 'gray',
          why: `数不出有效代码行（扫到了 ${c.files.length} 个文件，但没拿到逐文件的行数）。`
            + `这一项的分母必须是"被检查的代码行"，数不出来就只能算「不确定因素」`,
          gauge: G.density,
        };
      }
      const hit = c.scanRes.all.filter(f => f.rule === 'silent-catch' && f.severity === 'high');
      const kloc = c.codeLines / 1000;
      const density = hit.length / kloc;
      const detail = `${hit.length} 条 / ${kloc.toFixed(1)} 千行有效代码 = ${density.toFixed(2)}（阈值 ${DENSITY_MAX}；文件总行数 ${c.totalLines}，注释和空行不计入分母）`;
      return density <= DENSITY_MAX
        ? { state: 'green', detail }
        : { state: 'red', detail, evidence: hit.slice(0, 5) };
    },
  },
  // ── 这里原来有一盏 no_guard（"外部调用后有校验"），2026-12-11 删掉了 ──
  //
  // 它是一盏**结构上永远不可能红**的死灯：判据要 `severity === 'high'`，
  // 而规则把 severity 写死成 `'low'`（engine/rules/no-guard.mjs:97，
  // 注释写得很清楚："启发式，不进能不能上线的判断，只做人工巡检清单"）。
  // high 恒为 0 → 这盏灯恒绿。它不提供任何信息，却占掉一个"已检查"的位置。
  //
  // 为什么是删而不是"把规则升到 high"：实测这条规则在一个真项目上报 **635 条**，
  // 抽样第一条就是 `const req = https.request(options, (res) => {` ——
  // `https.request` 靠 `res.on('data')` / `req.on('error')` 事件回调，
  // 根本没有"返回值要校验"这回事。假阳性率高到升 high 就等于把灯板变成噪音机。
  //
  // 规则写作人的判断是对的（low + 巡检清单）。错的是灯板给它开了一扇要求 high 的门。
  // 这个能力在 agent 模式（tools/index.mjs 的 CATALOG）里还在，那里它按 low 用。
  // 防复发靠自测里那条"每盏灯的门槛必须可达"（bin/selftest.mjs）。
  {
    id: 'silent_promise',
    gate: { rule: 'silent-promise', severity: 'high' },
    needsScan: true,
    group: '出事看得见吗',
    title: '没有"异步失败被吞掉"',
    basis: 'absolute',
    rule: '严重度 high 的 silent-promise 必须为 0。'
      + '这类问题的形态是 `.catch(() => {})` / `.catch(function(){})` —— 失败被吞掉，'
      + '而外层什么都没留下：不记日志、不重抛、不写用户可见输出。'
      + '**和"静默失败密度"是两回事**：那一盏只看 `try { } catch { }`，'
      + '而现代代码里异常越来越少走 try，越来越多走 promise。'
      + '实测（2026-12-11）：一个 88 行的 H5 小游戏，4 处 `.play().catch(() => {})`，'
      + '浏览器拒绝 play → 画面停在第一帧、BGM 不响、进度条却到 100% —— 一处都不会被 try/catch 规则抓到。',
    judge: (c) => {
      if (!c.scanRes) return { state: 'gray', why: `扫描没跑成：${c.scanErr}`, gauge: G.scanFail(c.scanErr) };
      const all = c.scanRes.all.filter(f => f.rule === 'silent-promise');
      const hit = all.filter(f => f.severity === 'high');
      const soft = all.length - hit.length;
      const tail = soft ? `；另有 ${soft} 条只在事件/UI 里留了痕，不计` : '';
      return hit.length === 0
        ? { state: 'green', detail: `0 条彻底静默的${tail}` }
        : { state: 'red', detail: `${hit.length} 条失败被完全吞掉${tail}`, evidence: hit.slice(0, 5) };
    },
  },
  {
    id: 'cache_ttl',
    gate: { rule: 'unbounded-cache', severity: 'high' },
    needsScan: true,
    group: '出事看得见吗',
    title: '没有无界缓存',
    basis: 'absolute',
    rule: '严重度 high 的 unbounded-cache 必须为 0。'
      + 'high 只给"写入点在请求处理函数里"的那种 —— 键取自 req/request/ctx，一个请求一条键，进程活多久涨多久。'
      + '**纯映射表不算**（`CAT_MAP = {114:"小毛刷"}` 这种分类字典，数量有限，加 clear 反而是错的）。'
      // 为什么改：原来这盏灯不分严重度，实测一个真项目报 45 条，
      // 其中 34 条是 CAT_MAP 这种字典，把 6 条 loginAttempts（真泄漏）埋了。
      // 75% 是噪音的灯，人会直接关掉它 —— 那 6 条就永远没人看。
      + '另有 N 条 medium 会在详情里列出，不计入红。',
    judge: (c) => {
      if (!c.scanRes) return { state: 'gray', why: `扫描没跑成：${c.scanErr}`, gauge: G.scanFail(c.scanErr) };
      const all = c.scanRes.all.filter(f => f.rule === 'unbounded-cache');
      const hit = all.filter(f => f.severity === 'high');
      const soft = all.length - hit.length;
      const tail = soft ? `；另有 ${soft} 条中等置信度（多半是纯映射表，展开可看）` : '';
      return hit.length === 0
        ? { state: 'green', detail: `0 条会随请求增长的${tail}` }
        : { state: 'red', detail: `${hit.length} 条会随请求增长${tail}`, evidence: hit.slice(0, 5) };
    },
  },

  // ===== 三、能不能维护 =====
  {
    id: 'huge_function',
    gate: { rule: 'runaway-function', severity: 'high' },
    needsScan: true,
    group: '能不能维护',
    title: '没有规模失控的函数',
    basis: 'empirical',
    rule: '严重度 high 的 runaway-function 必须为 0（函数有效代码 >1000 行，或 return >60 个时给 high；200 行起只算 medium，不是红灯）。'
      + '1000 行是业界常用的"这已经没法靠读代码验证"的分界线，不是硬规矩',
    judge: (c) => {
      if (!c.scanRes) return { state: 'gray', why: `扫描没跑成：${c.scanErr}`, gauge: G.scanFail(c.scanErr) };
      const hit = c.scanRes.all.filter(f => f.rule === 'runaway-function' && f.severity === 'high');
      return hit.length === 0
        ? { state: 'green', detail: '0 个' }
        // 原来这里写「N 个函数超 1000 行」—— 实测被 return 触发的 high 会打脸：
        // 豆芽的 html2pptx.js 报「669 行 / 77 个 return」，详情却说「超 1000 行」。
        // high 的两个入口（>1000 行 / >60 return）都要说清楚，具体数字看 evidence。
        : { state: 'red', detail: `${hit.length} 个函数规模失控（high：>1000 行或 >60 个 return）`, evidence: hit.slice(0, 5) };
    },
  },
  {
    id: 'has_test',
    group: '能不能维护',
    title: '有自动化测试，说得清怎么跑',
    basis: 'absolute',
    rule: '满足任一即通过：① 有 *.test.* / *.spec.* 文件或 test/ 目录；② package.json 里有可跑的检查脚本（test / selftest / verify / check，且不是占位值）。'
      + '为什么把 selftest 也算：判据第一版只认 `test` 这个名字，于是本仓库（有 177 条断言的 selftest）被判红 —— '
      + '那是**判据窄了，不是没测试**。但另一半也不能装看不见：既然业界习惯 `npm test`，就该真的提供一个 test 别名，别让人猜',
    judge: (c) => {
      const scripts0 = (c.pkg && c.pkg.scripts) || {};
      if (!c.pkg && c.files.length === 0) return { state: 'gray', why: '既没有 package.json 也没扫到文件，判不了', gauge: G.testNoPkgNoFile };
      const testFiles = c.files.filter(f => /[.\-_](test|spec)\.[cm]?js$|[\\/](test|tests|__tests__)[\\/]/.test(f));
      const runnable = Object.entries(scripts0)
        .filter(([k, v]) => /^(test|selftest|verify|check)$/.test(k) && v && !/no test specified|exit 1/i.test(v));
      if (testFiles.length || runnable.length) {
        const parts = [];
        if (testFiles.length) parts.push(`${testFiles.length} 个测试文件`);
        if (runnable.length) parts.push(`可跑脚本：${runnable.map(([k, v]) => `${k}=${v}`).join('；')}`);
        return { state: 'green', detail: parts.join(' · ') };
      }
      if (!c.pkg) return { state: 'gray', why: '这个目标不是 Node 项目（没有 package.json），无法判断测试该放哪', gauge: G.testNoPkg };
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
      if (!c.pkg) return { state: 'gray', why: '没有 package.json，这一项不适用', gauge: G.lockNoPkg };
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
      if (!c.gitRoot) return { state: 'gray', why: '这里不是 git 仓库，判不了"有没有被提交"', gauge: G.secretNoGit };
      const bad = [];
      for (const pat of ['.env', '*.pem', '*.key', 'node_modules', 'dist', 'build']) {
        const r = gitTracks(c.gitRoot, pat);
        if (r.files === null) return { state: 'gray', why: `判不了"有没有被提交"：${r.error}`, gauge: G.secretGitErr };
        if (r.files.length) bad.push(`${pat}（${r.files.length} 个）`);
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
      if (!c.files.length) return { state: 'gray', why: '没有可扫的文件', gauge: G.secretNoFiles };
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
        return { state: 'gray', why: '既不是 git 仓库也没有 package.json，判不了 CI 该放哪', gauge: G.ciNoPkgNoGit };
      }
      return { state: 'red', detail: '没有 CI 配置，也没有可一键跑的检查脚本 —— 现在的检查全靠人记得手动跑' };
    },
  },

  // ===== 四、会不会漏出去（2026-12-25 加的第 13 盏灯）=====
  //
  // 来历：一个真实的前端页带着 **91 段**开发注释 —— 内部 P 编号、TaskState 这类状态名、
  // 字段名、接口逻辑、测试踩坑记录、运营数字，全在注释里。页面发给用户 = 源码也发给用户，
  // 右键「查看源代码」一秒钟就能看到这些。
  //
  // 为什么之前那 12 盏灯一条都抓不到：规则看的是 maskSource 屏蔽后的代码（注释对它们不存在），
  // 而没有内嵌 <script> 的页面还被整份跳过（理由写着"没东西可查"）——
  // 本仓库自己的 web/index.html 就在被跳过的那一批里，17 段注释全是「用户原话」「实际踩过」。
  //
  // 这一盏读的是整页 HTML（engine/rules/page-leak.mjs，htmlPage = true），
  // 引擎也被它带着改了：没有内嵌脚本的静态页不再整份跳过，要留下来给它看。
  {
    id: 'page_leak',
    gate: { rule: 'page-leak', severity: 'high' },
    needsScan: true,
    group: '会不会漏出去',
    title: '前端页没把内部信息带出去（注释里没有工单号 / 字段名 / 接口 / 踩坑 / 运营数字）',
    basis: 'absolute',
    rule: '发给浏览器的页面（.html / .htm / .vue）里，HTML 注释、内联 <script> 注释、<style> 注释不许带着内部信息：'
      + '工单号（P445）、内部日期（2026-12-18）、内部字段 / 状态名（TaskState / repeat_guard）、接口（/api/…）、'
      + '踩坑记录（踩过 / 修复前 / 复现 / 实测）、运营数字（94.7% / 562 单 / 3.2 万）、开发理由（用户原话 / 因为…）。'
      + '像密钥的（sk-… / Bearer … / password=…）算 critical。'
      + '分区 / 标题注释（`<!-- 灯板 -->`）不算；只写"多句说明"的注释算 medium，不点亮红灯。'
      + '**单独的 .js 不查** —— 分不清是发给浏览器的包还是后端代码，不算进这一项（写在口径里）',
    judge: (c) => {
      if (!c.scanRes) return { state: 'gray', why: `扫描没跑成：${c.scanErr}`, gauge: G.scanFail(c.scanErr) };
      const pages = c.files.filter(f => /\.(html?|vue)$/i.test(f));
      if (!pages.length) {
        return {
          state: 'gray',
          why: '这个目标里没有 HTML / Vue 页面 —— 这一项只查「发给浏览器看的那一层」（.html / .htm / .vue）',
          gauge: G.pageLeak,
        };
      }
      const hits = c.scanRes.all.filter(f => f.rule === 'page-leak');
      const hi = hits.filter(f => f.severity === 'high' || f.severity === 'critical');
      // 总数 / 每类条数从同一份 pageComments + classifyComment 数出来（口径和规则完全一致）。
      // 只在红灯时数也不算浪费：detail 里那个「注释 91 段」正是人最先想知道的数字。
      let total = 0, notes = 0;
      const byCat = {};
      for (const f of pages) {
        let html;
        try { html = fs.readFileSync(f, 'utf8'); } catch { continue; }
        for (const cm of pageComments(html)) {
          total++;
          const cl = classifyComment(cm.text);
          if (!cl) continue;
          if (cl.severity === 'medium') { notes++; continue; }
          for (const k of cl.cats) byCat[k] = (byCat[k] || 0) + 1;
        }
      }
      const tail = notes ? `；另有 ${notes} 段开发说明（多句解释，不算内部信息）` : '';
      if (!hi.length) {
        return {
          state: 'green',
          detail: total === 0
            ? `${pages.length} 个页面，没有注释`
            : `${pages.length} 个页面 · 注释 ${total} 段，都是分区 / 标题注释，不含内部信息${tail}`,
        };
      }
      const catTxt = Object.entries(byCat).sort((a, b) => b[1] - a[1])
        .map(([k, n]) => `${CAT_LABEL[k] || k} ${n}`).join(' / ');
      return {
        state: 'red',
        detail: `${pages.length} 个页面 · 注释 ${total} 段：**${hi.length} 段带内部信息**（${catTxt}）${tail}`,
        evidence: hi.slice(0, 5),
      };
    },
  },
];

// 短标题：只用于页面上那 12 张卡片。
//
// 为什么不直接截断 title：中文标题截断后常常丢掉最关键的那个词
// （"没有'静态可证必崩'的类型误用" 截到 8 字就只剩"没有'静态可证必崩"），
// 那比不显示更糟 —— 人看到半句话会自己脑补成别的意思。
//
// 也不用 title 完全替代：完整标题是"判据"的一部分，要能逐字核对。
// 所以短标题管"一眼认出是哪一项"，完整标题管"这一项到底在判什么"。
export const SHORT = {
  type_crash: '类型误用必崩',
  data_loss: '读失败覆盖写回',
  lint_error: '检查器 error',
  silent_density: '静默失败密度',
  no_guard: '调用后没校验',
  cache_ttl: '无界缓存',
  huge_function: '巨型函数',
  has_test: '有测试能跑',
  lockfile: '依赖可复现',
  no_secret_commit: '敏感文件没提交',
  no_hardcoded_secret: '没有硬编码密钥',
  has_ci: 'CI 或一键脚本',
  page_leak: '页面泄露内部信息',
};

// ─────────────────────────── 执行 ───────────────────────────

export function exitCodeOf(tally) {
  // 红 > 灰 > 绿。灰排在绿前面是刻意的：只要有"不确定因素"，就不能当"通过"退出 0。
  return tally.red ? 1 : (tally.gray ? 2 : 0);
}

/**
 * 跑一遍灯板。
 * 永不抛错 —— 判据崩了就是灰，扫描崩了就是整排灰。
 * 理由：这个函数的调用方是页面和 CI，抛错会让它们显示"出错了"，
 * 而"出错了"和"不确定因素"在这里是同一件事，没必要让上层区分。
 */
// 能力边界：这个工具**不查**什么。
//
// 实测（2026-12-13）：_blindspot 里 6 个样本埋了 14 个雷，红灯只抓到 3 个。
// s6-full 带 test / 锁文件 / CI，整排灯全绿，而 server.js 里就是一条现成的
// SQL 注入（`SELECT * FROM users WHERE name = '${name}'`）和一条命令注入。
// 而那份报告里"注入 / 业务逻辑 / 看不见 / 查不到"这几个词命中 **0 次**。
//
// 问题不在"没查出来"—— 静态规则本来就查不到业务逻辑、跨文件数据流、并发竞态。
// 问题在**没说**。"通过 12 / 不通过 0" 这句话，读者默认理解成
// "我看了，没事"，而实际是"我只看了这几类，其中不包括注入和竞态"。
//
// 所以这里做两件事，都不产生红灯：
//   ① 固定声明不覆盖的范围（notChecked）—— 每次都给，不管扫到什么；
//   ② 如果代码里出现注入的**形态**（模板串拼进 query / exec），
//      记进 hits —— 静态证不了会被利用，但足以让"能上"这句话不敢说满。
export const NOT_CHECKED = [
  'SQL 注入 / 命令注入（规则不做污点追踪，只做有限的拼接形态提示）',
  '并发竞态（读-改-写之间隔着 await、双花、超卖）',
  '业务逻辑错（会员反而更贵、第一页跳过 items[0]、金额正负号）',
  '跨文件数据流（A 文件读失败当空值，B 文件拿它覆盖写回）',
  '鉴权与越权（谁能调这个接口、ID 能不能猜）',
  '配置与依赖漏洞（CVE、过期依赖、密钥是否泄漏到仓库外）',
];

/**
 * 一句话结论 + 机器可读判定。**结论先行**，而且这句话本身要带住"我只看了什么"。
 *
 * 原来只有灯板计数，没有结论句 —— 于是"通过 12 / 不通过 0"被当成"没事"。
 * 第二版把"没覆盖注入和竞态"括号挂在句尾，可它还是附注：句子的主句是
 * "静态规则未见问题"，读的人只记得主句。于是第三版把 6 类盲区从"列在下面"
 * 改成**判定的一部分**：
 *   ① verdict 是机器读的判定（code/label/canShip），页面、终端、JSON、HTML
 *      四个出口都只从它派生，不再各自拼"看起来还行"的文案；
 *   ② conclusion 必须以 verdict.label 开头，保证"读到的第一词就是判定"；
 *   ③ 全绿且无 hits 时也**没有**"通过"这一档 —— 那 6 类一次没查，
 *      谁点头谁负责，不是这工具点头。canShip 在四种分支里恒为 false。
 *
 * 退出码不跟着 verdict 走（exitCodeOf 仍只看 red/gray）：那是"灯板过不过"，
 * 给人当 CI 闸门用的；verdict 说的是"这份报告能授权什么"，两件事。
 *
 * 为什么抽成导出的纯函数：limited 分支要求 0 红 0 灰 0 hits，而临时目录
 * 天然带 4 盏灰（没 package.json / 不是 git 仓库），要把它凑齐就得把断言
 * 押在"这台机器装没装 git"上 —— 那个环境一变，测的就不是判定了。
 * 现在四个分支都能直接用 tally + hits 喂出来。
 */
export function verdictOf(tally, hits = []) {
  const verdict = tally.red
    ? { code: 'stop', label: '不能上', canShip: false }
    : tally.gray
      ? { code: 'incomplete', label: '没查完', canShip: false }
      : hits.length
        ? { code: 'suspect', label: '不能当通过', canShip: false }
        : { code: 'limited', label: '不能当通过', canShip: false };
  const uncheckedShort = NOT_CHECKED.map(s => s.split('（')[0]);

  let conclusion;
  if (verdict.code === 'stop') {
    conclusion = `${verdict.label}：${tally.red} 项不通过`;
  } else if (verdict.code === 'incomplete') {
    conclusion = `${verdict.label}：${tally.gray} 项不确定因素（没判定），不能当通过`;
  } else if (verdict.code === 'suspect') {
    const kinds = [...new Set(hits.map(h => h.kind))].join(' / ');
    // 这里不用 ** 加粗：这句话会同时进终端、页面、JSON 三个地方，
    // 而只有页面认 CSS、终端只认 ANSI、JSON 谁也不认。写成纯文本最省事，
    // 强调交给调用方的样式去做（页面给橙色边框，终端给整行）。
    conclusion = `${verdict.label}：静态规则那 ${tally.green} 类没报问题，`
      + `但检测到 ${kinds} 形态（${hits.length} 处），而注入与竞态本工具不覆盖。`
      + '这句话只说明灯板没报，不是「可以上」';
  } else {
    const gaps = `${NOT_CHECKED.length} 类本工具一次都没查（${uncheckedShort.join(' / ')}）`;
    conclusion = `${verdict.label}：静态规则那 ${tally.green} 类没报问题，但有 ${gaps}。`
      + `它只证明「这 ${tally.green} 类没问题」，不是「可以上」`;
  }
  return { verdict, conclusion };
}

// 跳过的文件：路径相对目标目录（和 coverage.hits、findings 的口径一致），
// 这样同一份 payload 可以直接贴给人看，不用再解释绝对路径。
// 这份清单的用处不是"记录一下"：没扫到的文件里有什么问题，这些灯一条都不知道，
// 而"什么都没说"的样子和"扫过、没问题"一模一样 —— 必须把它摆在同一个屏幕上。
//
// skipped 的出处见 collectContext 里那段（2026-12-24）。
function relSkipped(ctx, target) {
  return (ctx.skipped || []).map(s => ({
    file: path.relative(target, s.file) || path.basename(s.file),
    reason: s.reason,
  }));
}

// 把跳过清单按原因归组。
//
// 为什么必须归组（2026-12-24 自扫本仓库时看到的）：`docs/evidence/*.html`
// 那批纯静态报告页没有内嵌 script，引擎按设计记进 skipped —— 一次 148 条。
// 平铺出来（"跳过 148 个文件" + 前 5 条文件名）会做两件坏事：
//   ① 把一个**按设计不算问题**的类别（没有 script 的 HTML）说得像告警；
//   ② 真正该看的那个类别（超 4MB 上限，里面的问题一条没看）被淹在 145 条里。
// 归组之后每个类别一行、各有条数和例子 —— 数量还在，重点也还在。
// 归一化理由里的数字（"单行 512 字符"和"单行 300 字符"是同一类），
// 口径和 tools/index.mjs 里 skippedByReason 一致。
export function groupSkipped(skipped = []) {
  const map = new Map();
  for (const s of skipped) {
    const key = String(s.reason || '').replace(/\d+(\.\d+)?/g, 'N');
    const g = map.get(key) || { reason: String(s.reason || ''), count: 0, files: [] };
    g.count++;
    if (g.files.length < 3) g.files.push(s.file);
    map.set(key, g);
  }
  return [...map.values()].sort((a, b) => b.count - a.count);
}

export async function runCheckup(root, opts = {}) {
  const target = path.resolve(root);
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : () => {};

  let ctx;
  try {
    onProgress({ phase: 'scan', text: '扫代码' });
    ctx = await collectContext(target, opts);
  } catch (e) {
    // 连上下文都收不到：整排灰，而且要说清原因。
    // 不能返回空数组 —— 空数组在页面上是"0 盏灯"，看起来像这项功能不存在。
    const results = CHECKS.map(chk => ({
      id: chk.id, group: chk.group, title: chk.title, short: SHORT[chk.id] || chk.title,
      basis: chk.basis, rule: chk.rule,
      state: 'gray', why: `上下文收集失败：${e.message}`, gauge: G.noCtx,
    }));
    return {
      target,
      generatedAt: new Date().toISOString(),
      error: e.message,
      scale: { files: 0, lines: 0 },
      skipped: [],
      tally: { green: 0, red: 0, gray: results.length },
      results,
    };
  }

  const results = CHECKS.map(chk => {
    let r;
    try {
      r = chk.judge(ctx) || { state: 'gray', why: '判据没有返回结果（这是代码 bug）', gauge: G.judgeCrash };
    } catch (e) {
      // 判据自己崩了 → 灰，不许当绿，也不许当红
      r = { state: 'gray', why: `判据执行出错：${e.message}`, gauge: G.judgeCrash };
    }

    // ── 后置闸：一个源文件都没扫到时，"0 条"不是结论，是没看 ──────────
    //
    // 这一道闸放在 judge **外面**，不是每个 judge 里各写一遍。理由有两条：
    //
    // ① 实测（2026-12-11）拿一个纯 Python 项目跑灯板，得到
    //       通过 6 / 不通过 2 / 不确定因素 4
    //    其中 5 盏绿是自己写着"0 条（扫了 0 个文件）"还给绿的 ——
    //    因为每个 judge 只判 `c.scanRes` 存不存在，不判扫到了几个文件。
    //    main.py 里一句 `except: pass` 一条都没报出来，结论却是"通过"。
    //    换一种语言 = 全绿，这比漏报更坏：它给了一个**看起来正常的结论**。
    //
    // ② 写在 judge 里意味着每新增一个判据都要记得写一遍，忘一个就漏一个。
    //    改成声明式（`needsScan: true`）+ 统一闸，新判据只要声明就会被保护，
    //    而"忘了声明"是能在代码里一眼看出来的（judge 里用了 c.scanRes 却没声明）。
    //
    // 注意只降不升：这里只把绿/红改成灰，绝不把灰改成绿。
    // 灰本身仍然不是通过 —— 退出码 2，比"全绿"更让上层警觉。
    if (chk.needsScan && ctx.files.length === 0 && r.state !== 'gray') {
      const exts = (ctx.sourceExts || []).join(' / ') || 'js / ts / html 这类';
      // 0 个文件有两种完全不同的原因，不许混成一句"这个工具不认这门语言"：
      //   ① 目录里真没有源文件（语言不对 / 路径选错）
      //   ② 有源文件，但被**跳过了**（超体积上限 / 生成物特征 / HTML 没内嵌脚本）
      // 实测（2026-12-24，AIkefu）：一个 2.5MB 的 ai-guide.js 走的是 ②，
      // 而当时这里只有 ① 那句文案 —— 对着一个 Node 项目说"也许你给的是 Python 项目"。
      const sk = ctx.skipped || [];
      const skNote = sk.length
        ? `注意：目录里不是没有源码 —— 有 ${sk.length} 个文件被**跳过**了（没扫）：`
          + `${path.basename(sk[0].file)}（${sk[0].reason}）`
          + `${sk.length > 1 ? ` 等 ${sk.length} 个` : ''}。`
          + '跳过不算"查过没问题"：把那个文件缩小、拆开，或调 opts.maxBytes 放宽上限后重跑。'
        : '';
      r = {
        state: 'gray',
        why: `一个源文件都没扫到，所以这一项**根本没看**。`
          + (skNote || `这个工具只认 ${exts} 这几类后缀；`
            + `如果目标是别的语言（Python / Go / Java / C# …），那这不是"通过"，是"这个工具不适用于它"。`)
          + `别把它当成绿灯用 —— 换一个能查这门语言的工具，或者先确认目录选对了`,
        gauge: G.noSource,
      };
    }

    // ── 后置闸 2：规则自己崩了，"0 条"是假绿 ────────────────────────────
    //
    // 实测（2026-12-13）：`unbounded-cache` 在"写入点在模块顶层"时抛
    // TypeError，engine 老老实实把它记进 `ruleErrors`（注释还写着"规则自己崩了
    // 要吵出来"），**但没有任何一处读这个字段** —— 灯板上是
    //      ● 没有无界缓存  0 条会随请求增长的
    // 一条真问题和一个崩掉的规则，长得完全一样。这正是这个工具在别人代码里
    // 专抓的病：数据层说"我崩了"，展示层替它说"我查了，没问题"。
    //
    // 放在这里而不是每个 judge 里，理由和上面那道闸一样：横切的判据写一次，
    // 靠 `chk.gate.rule` 声明，新判据只要声明 gate 就自动被保护。
    //
    // 只降不升：绿/红 → 灰。灰不是通过，退出码 2，比"全绿"更让上层警觉。
    // 不判成红，是因为"抛错的那几个文件没看"不等于"其他文件有问题" ——
    // 说成红就是替一条没跑完的规则编结论。
    if (chk.gate && ctx.scanRes && r.state !== 'gray') {
      const errs = (ctx.scanRes.ruleErrors || []).filter(e => e.rule === chk.gate.rule);
      if (errs.length) {
        const first = errs[0];
        r = {
          state: 'gray',
          why: `规则 \`${chk.gate.rule}\` 在 ${errs.length} 个文件上抛错，这一项**没查完**。`
            + `第一个：${path.basename(first.file || '?')} → ${first.message}。`
            + '抛错的那几个文件里，这类问题一条都没看。'
            + '这不是通过 —— 把它当绿灯用，等于用一条崩掉的规则给代码背书。',
          gauge: G.ruleCrash(chk.gate.rule, errs.length),
        };
      }
    }

    return {
      id: chk.id, group: chk.group, title: chk.title, short: SHORT[chk.id] || chk.title,
      basis: chk.basis, rule: chk.rule,
      ...r,
    };
  });

  const tally = {
    green: results.filter(r => r.state === 'green').length,
    red: results.filter(r => r.state === 'red').length,
    gray: results.filter(r => r.state === 'gray').length,
  };

  // ── 能力边界：这个工具**不查**什么（来历见模块级 NOT_CHECKED 上面那段）──
  // 这里只留"怎么扫"：固定声明 NOT_CHECKED（每次都给），再扫注入形态记进 hits。
  // 注入形态探针。
  //
  // 注意：不能写成 `[^`'"]*` 这种"排除所有引号"的字符类 —— 实测
  // `db.query(\`SELECT * FROM users WHERE name = '${name}'\`)` 里
  // 模板串中间就带单引号，字符类会在那里停住，永远走不到 `${`，于是
  // 一条最典型的 SQL 注入**探测不到**（第一次写就踩了这个坑，s6 只报了命令拼接）。
  // 模板串只以反引号为界，里面的 ' 和 " 都是普通字符。
  const INJECTION_PROBES = [
    { id: 'sql', name: 'SQL 拼接', re: /\b(?:db\s*\.\s*)?(?:query|execute|raw)\s*\(\s*`[^`]*\$\{/ },
    { id: 'sql-concat', name: 'SQL 拼接', re: /\b(?:db\s*\.\s*)?(?:query|execute|raw)\s*\(\s*['"][^'"]*['"]\s*\+/ },
    { id: 'cmd', name: '命令拼接', re: /\b(?:exec|execSync|spawn|spawnSync|execFile)\s*\(\s*`[^`]*\$\{/ },
    { id: 'cmd-concat', name: '命令拼接', re: /\b(?:exec|execSync|spawn|spawnSync|execFile)\s*\(\s*['"][^'"]*['"]\s*\+/ },
  ];
  const hits = [];
  for (const f of ctx.files) {
    let src;
    try { src = fs.readFileSync(f, 'utf8'); } catch { continue; }
    for (const p of INJECTION_PROBES) {
      if (p.re.test(src)) hits.push({ kind: p.name, file: path.relative(target, f) || path.basename(f) });
    }
  }
  const coverage = { notChecked: NOT_CHECKED, hits };

  // 跳过清单：路径相对目标目录（和 coverage.hits、findings 口径一致），
  // 口径与归组理由见上面 relSkipped / groupSkipped 那两段。
  const skipped = relSkipped(ctx, target);

  // 判定与结论句都从 verdictOf 来（改它的理由见那个函数的注释）。
  const { verdict, conclusion } = verdictOf(tally, hits);

  return {
    target,
    generatedAt: new Date().toISOString(),
    scale: { files: ctx.files.length, lines: ctx.totalLines },
    // 跳过清单进了 --json / 终端 / HTML / 页面四个出口（少一个就等于没报）。
    skipped,
    // 用了基线就得说出来：{known, fresh} 分别是"被压掉的已知问题"和"新增"。
    // 不写出来的话，人看到"0 条"会以为是"没有"，其实是"都被基线吞了"。
    baseline: ctx.baselineInfo || null,
    verdict,
    conclusion,
    coverage,
    tally,
    results,
  };
}

// ─────────────────────────── 静态 HTML（CLI --html 用） ───────────────────────────

/**
 * 独立 HTML 灯板。给人存档、贴群、当附件用。
 * 页面上那套是活的，这个是死的 —— 死的那份必须自带"不确定因素不是通过"这句，
 * 因为截图转出去之后没人再解释它。
 */
export function renderHtml(p) {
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
    // 灰（不确定因素）必须带口径：怎么算 + 怎么自证。只写"不确定"等于把球踢回去不给路径。
    const gauge = r.state === 'gray' && r.gauge ? `<div class="gauge"><b>口径（可自证）</b>：${esc(String(r.gauge).replace(/^口径：/, ''))}</div>` : '';
    return `
    <div class="card" style="border-left:4px solid ${color[r.state]};background:${bg[r.state]}">
      <div class="row">
        <span class="dot" style="background:${color[r.state]}"></span>
        <span class="title">${esc(r.title)}</span>
        <span class="tag" style="color:${color[r.state]}">${esc(LABEL[r.state])}</span>
      </div>
      ${lines.map(l => `<div class="detail">${esc(l)}</div>`).join('')}
      ${gauge}
      ${evs}
      <details>
        <summary>判据（${r.basis === 'absolute' ? '客观' : '经验阈值'}）</summary>
        <div class="rule">${esc(r.rule)}</div>
      </details>
    </div>`;
  };

  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<!-- 死灯板也必须是"先给判定、再给灯"：截图转出去只剩这一屏，
     灯板计数（通过 12 / 不通过 0）单看就是"没事"，判定句和 6 类盲区必须跟着走。 -->
<title>体检灯板 · 希孚之翼 · ${esc(path.basename(p.target))}</title>
<style>
  :root{--ink:#1d1d1f;--sub:#6e6e73;--line:#e5e5e7;--bg:#fff}
  *{box-sizing:border-box}
  body{margin:0;padding:32px 20px 64px;background:var(--bg);color:var(--ink);
       font:15px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif}
  .wrap{max-width:860px;margin:0 auto}
  h1{font-size:22px;font-weight:600;margin:0 0 6px;letter-spacing:-.01em}
  .meta{color:var(--sub);font-size:13px;margin-bottom:24px}
  .tally{display:flex;gap:10px;margin-bottom:16px;flex-wrap:wrap}
  .pill{padding:10px 18px;border-radius:12px;font-size:14px;font-weight:500}
  .verdict{border-left:4px solid #e08e00;background:#fff8e6;color:#5f4300;padding:12px 16px;border-radius:10px;margin:0 0 18px;font-size:14px;font-weight:550}
  .verdict.bad{border-left-color:#c62828;background:#fdecea;color:#8a1c1c}
  .scope{font-size:13px;color:var(--sub);margin:0 0 24px;padding:12px 16px;border:1px solid var(--line);border-radius:12px}
  .scope b{display:block;color:var(--ink);font-weight:600;margin-bottom:6px}
  .scope ul{margin:0;padding-left:18px}
  .scope .hit{margin-top:8px;color:#8a3b12}
  h2{font-size:14px;font-weight:600;color:var(--sub);margin:28px 0 12px;letter-spacing:.02em}
  .card{border-radius:12px;padding:14px 16px;margin-bottom:10px}
  .row{display:flex;align-items:center;gap:10px}
  .dot{width:10px;height:10px;border-radius:50%;flex:none}
  .title{font-weight:550;flex:1}
  .tag{font-size:12px;font-weight:600;flex:none}
  .detail{color:var(--sub);font-size:13px;margin:6px 0 0 20px;word-break:break-word}
  .gauge{color:var(--ink);font-size:13px;margin:6px 0 0 20px;padding:8px 10px;background:rgba(0,0,0,.035);border-radius:8px;word-break:break-word}
  details{margin:8px 0 0 20px}
  summary{font-size:12px;color:var(--sub);cursor:pointer;list-style:none}
  summary::-webkit-details-marker{display:none}
  summary:before{content:"▸ ";display:inline-block;transition:transform .15s}
  details[open] summary:before{transform:rotate(90deg)}
  .rule{font-size:12.5px;color:var(--sub);margin-top:8px;padding:10px 12px;background:rgba(0,0,0,.03);border-radius:8px;white-space:pre-wrap}
  .evs{margin:8px 0 0 20px}
  .ev{font:12px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--sub);margin-top:4px;word-break:break-all}
  .foot{color:var(--sub);font-size:12.5px;margin-top:28px;padding-top:16px;border-top:1px solid var(--line)}
  .sign{color:var(--sub);font-size:12px;margin-top:10px} .sign a{color:inherit}
</style></head><body><div class="wrap">
  <h1>体检灯板</h1>
  <div class="meta">${esc(p.target)}<br>${esc(p.scale.files)} 个文件 / ${(p.scale.lines / 1000).toFixed(1)} 千行 · ${esc(p.generatedAt.replace('T', ' ').slice(0, 19))}${
    (p.skipped || []).length
      ? `<br><span style="color:#8a3b12">另有 ${p.skipped.length} 个文件被跳过、没扫到：${groupSkipped(p.skipped).map(g => `${g.count} 个「${esc(g.reason)}」${g.files.length ? `（${esc(g.files.join('、'))}${g.count > g.files.length ? ' 等' : ''}）` : ''}`).join('；')} —— 这些文件里的问题一条都没看，别当成没问题。</span>`
      : ''}</div>
  <div class="tally">
    <span class="pill" style="background:${bg.green};color:${color.green}">通过 ${p.tally.green}</span>
    <span class="pill" style="background:${bg.red};color:${color.red}">不通过 ${p.tally.red}</span>
    <span class="pill" style="background:${bg.gray};color:${color.gray}">不确定因素 ${p.tally.gray}</span>
  </div>
  ${p.conclusion ? `<div class="verdict${p.verdict && p.verdict.code === 'stop' ? ' bad' : ''}">${esc(p.conclusion)}</div>` : ''}
  ${p.coverage && Array.isArray(p.coverage.notChecked) ? `<div class="scope">
    <b>本工具不检查（没查 ≠ 查过没问题）</b>
    <ul>${p.coverage.notChecked.map(s => `<li>${esc(s)}</li>`).join('')}</ul>${
    (p.coverage.hits || []).length
      ? `<div class="hit">扫描到注入形态 ${(p.coverage.hits || []).length} 处（${esc([...new Set(p.coverage.hits.map(h => h.kind))].join(' / '))}）—— 不产生红灯，静态证不了会不会被利用，请人工确认。</div>`
      : ''}
  </div>` : ''}
  ${groups.map(g => `<h2>${esc(g)}</h2>${p.results.filter(r => r.group === g).map(card).join('')}`).join('')}
  <div class="foot">
    「不确定因素」不是通过 —— 它表示这一项在这次目标上没被判出结果（工具没装 / 不是 git 仓库 / 缺必要信息）。每一条都写了「口径（可自证）」：照着做一遍，它就能变成通过或不通过，而不是一直悬着。<br>
    这个工具没有「通过」这一档：全绿也只是「这 ${p.tally.green} 类没报问题」，上面那 ${(p.coverage && p.coverage.notChecked || []).length} 类它一次都没查。<br>
    「经验阈值」那几项的数值是可调的，调之前请先看抽样，别为了让灯变绿去改阈值。
  </div>
  <div class="sign">希孚之翼 · 出处 <a href="https://github.com/chickenboy-jyc/dsh-agent">github.com/chickenboy-jyc/dsh-agent</a> · © 2026 panyiqi · 源码可见许可：转载 / 截图请保留本行，禁止复制源码或报告版式再发布。</div>
</div></body></html>`;
}
