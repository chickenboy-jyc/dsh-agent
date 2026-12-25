// 扫描引擎：CLI 和 MCP 服务共用同一份逻辑。
// 不给"工具"和"agent 调用"各写一套 —— 两套实现一旦漂移，
// 就会出现"我本地跑没问题，agent 跑出来不一样"这种事。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { applyBaseline, buildBaseline, summarize, verdict } from './report.mjs';
// maskSource 用来算"有效代码行"（密度判据的分母）。
// 复用它而不是另写一个"去注释" —— 屏蔽规则必须和规则引擎看到的完全一致，
// 否则会出现"分母里算的注释"和"规则实际看的代码"是两份不同的东西。
import { maskSource } from './scan.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RULES_DIR = path.join(HERE, '..', 'rules');

export const VERSION = '0.1.0';

export async function loadRules(only) {
  const files = fs.readdirSync(RULES_DIR).filter(f => f.endsWith('.mjs')).sort();
  const rules = [];
  for (const f of files) {
    const mod = await import(pathToFileURL(path.join(RULES_DIR, f)).href);
    if (!mod.id || typeof mod.run !== 'function') continue;
    if (only && only.length && !only.includes(mod.id)) continue;
    rules.push(mod);
  }
  return rules;
}

// ── 收哪些文件 ────────────────────────────────────────────────
//
// 原来的清单只有 .js 系。实测代价（2026-12-11）：拿一个真实交付物跑 ——
// 桌面上的单文件 H5 小游戏，226 行，其中 104 行是 <script> 里的 JS ——
// 一个源文件都没收到，整排灯全判"没查成"。对使用者来说这和"工具坏了"没区别。
// 而单文件 HTML 是最常见的交付形态之一（活动页、小游戏、演示页都是）。
//
// 所以把 .html/.htm/.vue 也收进来，但**不能整份喂给规则**：
// HTML 标签、CSS、文案都会进到规则的视野里，而规则是按 JS 语法写的。
const HTML_EXT = /\.(html?|vue)$/i;

// 认识的扩展名，只在这一处定义。
//
// 为什么单独导出：`lib/checkup.mjs` 在"一个源文件都没扫到"的时候要跟人说
// **它到底认哪些后缀** —— 不然人只知道"没查成"，不知道下一步该干什么
// （换个语法？改用别的工具？还是这个目录本来就不该扫？）。
// 这份清单如果是手写在文案里的，将来加了 .py 支持就会两边不一致，
// 而那种不一致最坏：文案说"我只认 js"，实际已经认了，人会去做无谓的转换。
export const SOURCE_EXTS = ['mjs', 'cjs', 'js', 'jsx', 'ts', 'tsx', 'html', 'htm', 'vue'];

export function collectFiles(target, out = [], ignore = null, baseDir = null) {
  const st = fs.statSync(target);
  if (st.isFile()) { out.push(target); return out; }   // 显式指定的文件不受忽略清单影响
  const base = baseDir || target;
  for (const e of fs.readdirSync(target, { withFileTypes: true })) {
    const p = path.join(target, e.name);
    if (ignore && ignore(path.relative(base, p))) continue;
    if (e.isDirectory()) collectFiles(p, out, ignore, base);
    else if (/\.(mjs|cjs|js|jsx|ts|tsx)$/.test(e.name) || HTML_EXT.test(e.name)) out.push(p);
  }
  return out;
}

// ── HTML / Vue 里的内嵌脚本 ────────────────────────────────────
//
// 做法是**行号对齐的抽取**：非脚本区的字符全换成空格（保留 \n），
// 脚本区原样保留。这样规则报出来的 line 就是 HTML 里的真实行号 ——
// 没有行号映射表，也就没有"映射算错指错地方"这种可能。
//
// 不收的几类，理由都是"收进来只会产生假结论"：
//   · <script src="...">  —— 没有内容，抽出来是空的
//   · type="application/json" / text/template / text/x-template
//     —— 里面是数据或模板，不是代码。对着 JSON 报"这里没有 try/catch"
//        是典型的"判据接错了对象"
const SCRIPT_RE = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;

export function extractHtmlScripts(html) {
  const chars = html.split('');
  for (let i = 0; i < chars.length; i++) if (chars[i] !== '\n') chars[i] = ' ';

  const scripts = [];
  SCRIPT_RE.lastIndex = 0;   // 带 g 的正则是有状态的，复用前必须复位
  let m;
  while ((m = SCRIPT_RE.exec(html))) {
    const attrs = m[1] || '';
    const body = m[2] || '';
    const type = (attrs.match(/\btype\s*=\s*["']([^"']+)["']/i) || [])[1];
    const isJs = !type
      || /^(module|text\/javascript|application\/javascript|text\/ecmascript)$/i.test(type.trim());
    if (!isJs) continue;
    if (!body.trim()) continue;
    const start = m.index + m[0].indexOf('>') + 1;
    for (let i = 0; i < body.length; i++) chars[start + i] = body[i];
    scripts.push({ line: html.slice(0, start).split('\n').length, type: (type || 'classic').trim() });
  }

  const code = chars.join('');
  // 有效代码行：抽取后又屏蔽掉注释，剩下的非空行。
  //
  // 为什么必须屏蔽注释（2026-12-11 实测，这是判据被"形式"骗掉的一次）：
  // 同一段代码、一个字节没改，只在后面追加 950 行注释 ——
  //   原样   11 行 → 密度 83.33 → 红
  //   +注释 961 行 → 密度  1.04 → 绿
  // 阈值 1.5 是"偶发还是成片"的分界，而分母能被零成本吹大 87 倍，
  // 它就不再是判据，只是个装饰。加注释这件事连改代码都不需要。
  const codeLines = maskSource(code).split('\n').filter(l => l.trim()).length;
  return { code, scripts, codeLines };
}

// 忽略清单：默认值 + .shipcheckignore + --ignore
// 默认值不是"审美"，是"这些路径里的问题不该算进这次判断"：
// 依赖、构建产物、备份文件、压过的文件。
//
// `.bak` 那条原来是 `/\.bak$/` —— 只认"名字正好以 .bak 结尾"。实测（2026-12-24，
// AIkefu staging 的 routes/ 目录）撞上的是另一种备份命名：
//     ai-guide.js.bak_p395_ai-guide.js
// 结尾是 .js 不是 .bak，于是它被当成源码收进扫描：一份 2.5MB 的旧副本，
// huge_function 那盏红的 3 条证据全来自它 —— 人照着去改，改的是已经不跑的那份文件。
// 备份命名是"作者各自的习惯"：.bak / .bak_xxx / .bak-2 / .bak.old。
// 所以判"文件名里有没有 .bak 这一段"，而不是"是不是正好以它结尾"。
// 只认 `.bak` 这个段，不扩大到 `*.old` / `*.orig`：那两类在真项目里
// 偶尔是真的源码（比如 old/ 目录下的实现），收紧了会静默漏扫。
const DEFAULT_IGNORE = [
  /(^|[\\/])node_modules([\\/]|$)/, /(^|[\\/])\.git([\\/]|$)/,
  /(^|[\\/])out([\\/]|$)/, /(^|[\\/])dist([\\/]|$)/,
  /(^|[\\/])_bak_/, /\.bak([._-]|$)/, /\.min\.js$/,
];

// 同一份"不该算进结论的目录"，要交给**外部检查器**一份。
//
// 实测代价（2026-12-11）：拿一个 Vue 项目跑，自研规则按上面的清单跳过了
// node_modules，但 oxlint 拿到的是裸目录 —— 它扫了 11213 个文件、34713 条诊断，
// "检查器 error" 那盏灯红在别人写的 .d.ts 上。而同一次禁用 node_modules 之后，
// 是 18 个文件 0 条诊断。
//
// 这条错的性质是"两套忽略规则各写一份"：自研的跳过、外部的没跳过，
// 于是同一台灯板上一半结论算的是自己的代码，另一半算的是 npm 包。
// 所以清单只能有一份，两边都从这里取。
const IGNORE_DIR_NAMES = ['node_modules', '.git', 'out', 'dist'];

// 转成外部工具认的 glob（oxlint/eslint 的 --ignore-pattern 语义）。
// 目录形态给 `**/dist/**` 这种；文件级只补了 `.bak*` 一类 ——
// 原注释说"文件级的（.bak / .min.js）外部工具本来也不看"，实测不成立：
// oxlint 按后缀收文件，`ai-guide.js.bak_p395_ai-guide.js` 结尾是 `.js`，
// 它照样去 lint 一份备份副本（自研规则这边现在按 DEFAULT_IGNORE 跳过它，
// 两边不一致就又回到 2026-12-11 那个"一半灯算自己代码、一半算别人"的坑）。
// 其余文件级（.min.js）仍不传：压缩文件本来不该 lint，多传只会多一个
// 老版本 oxlint 不认的参数（见 external.mjs 里那个"未知参数就退回不传"的兜底）。
export function externalIgnoreGlobs() {
  return [...IGNORE_DIR_NAMES.map(d => `**/${d}/**`), '**/*.bak*'];
}

export function makeIgnore(root, extra = []) {
  const pats = [...DEFAULT_IGNORE];
  const file = path.join(root, '.shipcheckignore');
  const lines = fs.existsSync(file)
    ? fs.readFileSync(file, 'utf8').split('\n')
    : [];
  for (const raw of [...lines, ...extra]) {
    const s = raw.trim();
    if (!s || s.startsWith('#')) continue;
    // 极简 glob：只支持 `*`。够用，且行为可预测。
    // 结尾的 `/` 视为"整个目录"，去掉后再拼 `(?:[\\/].*)?$`，
    // 否则 `fixtures/` 只能匹配 `fixtures/` 这一条路径本身，匹配不到里面的文件。
    const clean = s.replace(/[\\/]+$/, '');
    // 清单里的 `/` 要同时认 Windows 的 `\`：实测（2026-12-25）写 `web/_uicheck.html` 时，
    // 生成的正则要求字面 `/`，而 path.relative 在 Windows 给的是 `web\_uicheck.html` ——
    // 清单那一行等于没写（不报错，只是永远匹配不上）。
    const re = new RegExp('^' + clean
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\//g, '[\\\\/]')
      .replace(/\*/g, '[^\\\\/]*') + '(?:[\\\\/].*)?$');
    pats.push(re);
  }
  return (rel) => pats.some(re => re.test(rel));
}

const SEV_RANK = { critical: 0, high: 1, medium: 2, low: 3 };

// 单文件体积上限。
//
// 为什么要有：真实项目的 scripts/smoke/ 下躺着 .e2e.cjs / .dump.cjs 这类
// 10MB 的调试转储（一次 e2e 把所有请求响应都写进一个文件）。它们不是源码，
// 但既不是压缩的单行、也不在构建目录里，靠"像不像产物"识别不出来。
// 不设上限的后果是实测过一次的：单个文件 88 秒，整个工具像卡死了。
//
// 跳过必须**带理由报出来**（进 skipped，再由工具交到报告里），
// 不许悄悄少扫 —— 那正是这条工具自己抓的那类毛病。
//
// ── 2026-12-24：2MB → 4MB，以及"报出来"这一半以前只做了一半 ──────────
//
// 两件事一起被抓出来（同一个案例）：
//   ① 上限本身定小了。AIkefu 的 src/routes/ai-guide.js 是 **2.5MB / 39509 行**，
//      一个真实的、正在跑的核心路由文件，超过 2MB 就被整份跳过 ——
//      灯板上"规模 0 个文件 / 0.0 千行"，人只会以为目录选错了。
//      实测代价：2.5MB 单文件扫 2.3s、5MB 扫 9.9s，线性 —— 4MB 那档 3～4s，
//      付得起。上限是给 10MB 的 e2e 转储用的护栏，不是给"大一点的源码"设的门。
//   ② 引擎老老实实把跳过塞进了 `skipped`，但 checkup 灯板**从来不读它** ——
//      注释写着"不许悄悄少扫"，实际就是悄悄少扫。灯板这一侧已补（见
//      lib/checkup.mjs 的 skipped 字段 + 终端/HTML/页面三处出口）。
//
// 要更大就传 opts.maxBytes（scan 的选项；lib/checkup.mjs 会把 opts.maxBytes 透传下来）。
export const MAX_FILE_BYTES = 4 * 1024 * 1024;

// targets: 文件或目录数组
// opts: { only: string[], baseline: object|null, maxBytes }
// 打包/压缩产物的识别。
//
// 为什么必须做：拿一个真实项目目录跑，10665 个 JS 里 10566 个是构建产物，
// 命中 591 条里 486 条落在产物上（.buildtmp/*.tmp.js、douya-build/backend.js）。
// 而这些产物上的"问题"全是假的 —— 压缩后的单行代码没有可读的函数边界，
// 变量名被改成 a/b/c，任何静态判断都失去意义。
//
// 靠目录名穷举没有用：构建输出目录叫什么取决于作者（这里是 douya-build）。
// 所以按**内容特征**判：
//   · 单行超过 400 字符 —— 源码不会这么写，这是压缩/打包的痕迹
//   · 文件名 .tmp.js / .bundle.js / -min.js / .chunk.js
//   · 目录名里含 buildtmp / dist / bundle / chunk
//
// 只判"看起来是产物"，不做静默丢弃：调用方必须把 skipped 报出来。
function looksGenerated(file, src) {
  const rel = file.replace(/\\/g, '/');
  if (/\.(tmp|bundle|chunk)\.js$|-min\.js$|\.min\.js$/.test(rel)) return '文件名像构建产物';
  if (/(^|\/)(\.?buildtmp|bundle|chunks?|\.next|\.nuxt|coverage)(\/|$)/i.test(rel)) return '在构建输出目录里';

  // 单行长度：取前 80 行里最长的一行，够判断了（不用扫全文，省时间）
  const head = src.slice(0, 20000).split('\n', 80);
  const longest = head.reduce((n, l) => (l.length > n ? l.length : n), 0);
  if (longest > 400) return `单行 ${longest} 字符（压缩特征）`;
  return null;
}

export async function scan(targets, opts = {}) {
  const rules = await loadRules(opts.only);
  if (!rules.length) throw new Error('没有可用的规则');

  const files = [];
  // 每个文件属于哪个扫描根。基线指纹要用"相对根的路径"而不是文件名 ——
  // 只用文件名的后果实测（2026-12-11）：
  //   src/a.js 和 lib/a.js 都是 `fetch('/x').catch(() => {})`
  //   → 同一个指纹、计数 2
  //   → 两个都修好之后，在 module/a.js 里新引入同样的 bug
  //   → 基线说"压掉 2 条已知问题，本次只看新增（0 条）"，**新 bug 被藏掉了**
  // 而"只报新增"正是基线存在的唯一理由。
  // 相对根的路径同时满足两件事：项目整体挪目录基线仍有效（原设计意图），
  // 不同目录的同名文件也不再撞车。
  const rootOf = new Map();
  for (const t of targets) {
    if (!fs.existsSync(t)) throw new Error(`找不到：${t}`);
    const root = path.extname(t) ? path.dirname(t) : t;
    const ignore = makeIgnore(root, opts.ignore || []);
    const before = files.length;
    collectFiles(t, files, ignore);
    for (let i = before; i < files.length; i++) rootOf.set(files[i], root);
  }

  // 页面级规则（2026-12-25 加）：规则模块上写了 `htmlPage = true` 的，读的是整页 HTML
  // （不是抽出来的内联脚本），比如 page-leak（注释里有没有把内部信息带出去）。
  //
  // 它带来一个必须一起改的东西：没有内嵌 <script> 的静态页**不能再整份跳过**——
  // 注释恰恰就在那个"没东西可查"的地方（本仓库 web/index.html 就是这么被漏掉的：
  // 17 段注释，全是「用户原话」「实际踩过」，而它一直在 skipped 里躺着）。
  // 没有页面级规则时（比如 --only silent-catch）保持旧行为，理由照旧报出来。
  const pageRules = rules.filter(r => r.htmlPage);

  // 先分拣再跑规则：产物上的命中没有意义，跑了纯属浪费并污染结论。
  const kept = [];
  const skipped = [];
  const fileMeta = [];   // 每个被查文件的"查的是什么、有多少行代码"，报告层要用
  const limit = opts.maxBytes || MAX_FILE_BYTES;
  for (const f of files) {
    let src;
    try {
      // 先看体积再读内容：10MB 的转储光读进内存就不值得
      const st = fs.statSync(f);
      if (st.size > limit) {
        const mb = v => (v >= 1024 * 1024 ? `${(v / 1024 / 1024).toFixed(1)}MB` : `${Math.round(v / 1024)}KB`);
        skipped.push({ file: f, reason: `单文件 ${mb(st.size)}，超过 ${mb(limit)} 上限（生成物/转储特征）` });
        continue;
      }
      src = fs.readFileSync(f, 'utf8');
    } catch { continue; }

    // 原始内容要留一份：HTML 会被下面替换成"只含内联脚本"的 src，
    // 页面级规则（page-leak）要看的却是整页 —— 注释在标签里、在 <style> 里、在脚本里。
    const raw = src;

    // HTML / Vue：抽出内嵌脚本再往下走。行号已对齐，后面的流程不用知道这件事。
    let kind = 'js';
    let scripts = null;
    // 有效代码行 = 屏蔽注释后的非空行，不是文件总行数。
    // 口径必须和下面 HTML 分支、以及 extractHtmlScripts 保持一致 ——
    // 三处口径不同的话，密度判据会随文件类型漂移，那就没法比较了。
    let codeLines = maskSource(src).split('\n').filter(l => l.trim()).length;
    if (HTML_EXT.test(f)) {
      const ex = extractHtmlScripts(src);
      if (!ex.scripts.length) {
        if (pageRules.length) {
          // 没有 JS 可查，但页面本身要查（注释）。src 给空串：JS 规则在空串上跑出 0 条，
          // codeLines 记 0，不往密度分母里掺水；页面级规则读的是 raw。
          kept.push({ file: f, src: '', raw, kind: 'html-page' });
          fileMeta.push({ file: f, kind: 'html-page', scripts: [], codeLines: 0 });
          continue;
        }
        // 没有脚本的页面（纯静态页 / 只有外链）不该算"查过了"。
        // 收了它会让 checkup 的除零和分母都变味，所以明确报出来。
        skipped.push({ file: f, reason: 'HTML 里没有内嵌 <script>（或只有外链 / 非 JS 块），没东西可查' });
        continue;
      }
      kind = 'html-script';
      src = ex.code;
      scripts = ex.scripts;
      codeLines = ex.codeLines;
    }

    const why = opts.includeGenerated ? null : looksGenerated(f, src);
    if (why) { skipped.push({ file: f, reason: why }); continue; }
    kept.push({ file: f, src, raw, kind });
    fileMeta.push({ file: f, kind, scripts, codeLines });
  }

  let findings = [];
  const ruleErrors = [];
  for (const { file: f, src, raw, kind: k } of kept) {
    for (const r of rules) {
      let got = [];
      try {
        got = r.run(f, src, { raw, kind: k }) || [];
      } catch (e) {
        // 规则自己崩了要吵出来。一个静默失败的检查工具，等于没有检查工具。
        ruleErrors.push({ rule: r.id, file: f, message: e.message });
        continue;
      }
      const rootDir = rootOf.get(f);
      for (const g of got) {
        g.title = r.title;
        g.ruleId = r.id;
        // 相对扫描根的路径（统一用 /），给基线指纹用。
        // 拿不到根就留空 —— 指纹会退回文件名，那是旧行为，不会崩。
        if (rootDir) g.rel = path.relative(rootDir, f).replace(/\\/g, '/');
      }
      findings = findings.concat(got);
    }
  }

  findings.sort((a, b) =>
    (SEV_RANK[a.severity] - SEV_RANK[b.severity]) ||
    (a.file + String(a.line).padStart(8, '0')).localeCompare(b.file + String(b.line).padStart(8, '0')));

  const all = findings;
  let baselineInfo = null;
  if (opts.baseline) {
    const { fresh, known } = applyBaseline(all, opts.baseline);
    baselineInfo = { known: known.length, fresh: fresh.length };
    findings = fresh;
  }

  return {
    version: VERSION,
    files: kept.map(k => k.file),
    // 与 files 一一对应：kind 说明查的是整个文件还是 HTML 里的内嵌脚本，
    // codeLines 是有效代码行数（密度判据的分母必须用它，不能用文件总行数）
    fileMeta,
    skipped,
    all,
    findings,
    baselineInfo,
    ruleErrors,
    summary: summarize(findings),
    verdict: verdict(summarize(findings)),
  };
}

export { buildBaseline, summarize, verdict };
