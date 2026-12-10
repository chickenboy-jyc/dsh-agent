// 扫描引擎：CLI 和 MCP 服务共用同一份逻辑。
// 不给"工具"和"agent 调用"各写一套 —— 两套实现一旦漂移，
// 就会出现"我本地跑没问题，agent 跑出来不一样"这种事。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { applyBaseline, buildBaseline, summarize, verdict } from './report.mjs';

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

export function collectFiles(target, out = [], ignore = null, baseDir = null) {
  const st = fs.statSync(target);
  if (st.isFile()) { out.push(target); return out; }   // 显式指定的文件不受忽略清单影响
  const base = baseDir || target;
  for (const e of fs.readdirSync(target, { withFileTypes: true })) {
    const p = path.join(target, e.name);
    if (ignore && ignore(path.relative(base, p))) continue;
    if (e.isDirectory()) collectFiles(p, out, ignore, base);
    else if (/\.(mjs|cjs|js|jsx|ts|tsx)$/.test(e.name)) out.push(p);
  }
  return out;
}

// 忽略清单：默认值 + .shipcheckignore + --ignore
// 默认值不是"审美"，是"这些路径里的问题不该算进这次判断"：
// 依赖、构建产物、备份目录、压过的文件。
const DEFAULT_IGNORE = [
  /(^|[\\/])node_modules([\\/]|$)/, /(^|[\\/])\.git([\\/]|$)/,
  /(^|[\\/])out([\\/]|$)/, /(^|[\\/])dist([\\/]|$)/,
  /(^|[\\/])_bak_/, /\.bak$/, /\.min\.js$/,
];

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
    const re = new RegExp('^' + clean
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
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
const MAX_FILE_BYTES = 2 * 1024 * 1024;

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
  for (const t of targets) {
    if (!fs.existsSync(t)) throw new Error(`找不到：${t}`);
    const ignore = makeIgnore(path.extname(t) ? path.dirname(t) : t, opts.ignore || []);
    collectFiles(t, files, ignore);
  }

  // 先分拣再跑规则：产物上的命中没有意义，跑了纯属浪费并污染结论。
  const kept = [];
  const skipped = [];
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
    const why = opts.includeGenerated ? null : looksGenerated(f, src);
    if (why) skipped.push({ file: f, reason: why });
    else kept.push({ file: f, src });
  }

  let findings = [];
  const ruleErrors = [];
  for (const { file: f, src } of kept) {
    for (const r of rules) {
      let got = [];
      try {
        got = r.run(f, src) || [];
      } catch (e) {
        // 规则自己崩了要吵出来。一个静默失败的检查工具，等于没有检查工具。
        ruleErrors.push({ rule: r.id, file: f, message: e.message });
        continue;
      }
      for (const g of got) { g.title = r.title; g.ruleId = r.id; }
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
