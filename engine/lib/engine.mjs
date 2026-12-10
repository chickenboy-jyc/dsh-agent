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

// targets: 文件或目录数组
// opts: { only: string[], baseline: object|null, maxBytes }
export async function scan(targets, opts = {}) {
  const rules = await loadRules(opts.only);
  if (!rules.length) throw new Error('没有可用的规则');

  const files = [];
  for (const t of targets) {
    if (!fs.existsSync(t)) throw new Error(`找不到：${t}`);
    const ignore = makeIgnore(path.extname(t) ? path.dirname(t) : t, opts.ignore || []);
    collectFiles(t, files, ignore);
  }

  let findings = [];
  const ruleErrors = [];
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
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
    files,
    all,
    findings,
    baselineInfo,
    ruleErrors,
    summary: summarize(findings),
    verdict: verdict(summarize(findings)),
  };
}

export { buildBaseline, summarize, verdict };
