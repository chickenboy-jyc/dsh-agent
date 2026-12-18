// 第 0 步 · 先看懂「这是什么东西」，再决定哪项测试对它有意义。
//
// 用户原话（2026-12-18）：
//   「不同的任务测试的点都是不一样的 …… 有些前端页 只是一个 agent 根本不存在薅羊毛 投诉等问题
//     那样的话 2 号测试就显得没有意义 是不是就可以直接跳过了
//     …… 在测试开始之前第一步 你是要先理解这是个什么东西 再能从这个东西里面做出对应的诊断，
//     否则就跟挂错号一样 你明明是肚子疼 却给你腿去做CT」
//
// 为什么要有这一步：
//   · ② 的 8 个角色（刷单、领券、退款、越权）只对「有用户 + 有业务规则」的系统成立；
//   · ③ 的 7 个故障（服务挂、数据库断、支付超时）只对「有服务端状态」的系统成立；
//   · 拿一个纯静态页去跑 ②③，出来的「打穿 16 个缺口」「7/7 通过」说的是本工具自带的沙箱，
//     不是它的东西。跑得越多，越像在替它背书（挂错号还开了一堆检查单）。
//
// 这一步不是判决书，是分诊台：
//   · 判定必须带证据（文件:行号），判不准就明说「判不准」；
//   · 允许人改（手动选类型 → source: 'manual'，报告里记是谁定的）；
//   · 不适用就在页面上把那一项的按钮变灰、点不动（用户原话：「既然说 业务漏洞攻击和故障演练 不适用
//     那么下面就应该是灰色的 不能点击」）；接口还留着 demo:true 口子，但结果只能标成演示
//     （打内置沙箱，不是你的项目）。
//
// 边界：这里全是静态线索（package.json / README / 源码关键字），不是把项目跑起来看。
// 所以每条判定都带「依据」，confidence 低的时候别当定论用。

import fs from 'node:fs';
import path from 'node:path';

// ─────────────────────────── 类型目录 ───────────────────────────
// 每一项：id / label（显示名）/ what（一类项目的一句话说明，没读到 description 时用）。
export const KINDS = [
  { id: 'static-page', label: '静态页 / 单页小应用', what: '一个静态网页（HTML/CSS/JS），没有后端：打开浏览器就能用，数据留在浏览器里。' },
  { id: 'frontend-spa', label: '前端应用（有构建）', what: '前端应用（Vue / React 这类，要构建）：页面在浏览器里跑，没有自己的后端。' },
  { id: 'miniprogram', label: '微信小程序', what: '微信小程序：页面 + 配置，后端可能在云函数里，也可能在别处。' },
  { id: 'backend-api', label: '后端服务 / API', what: '后端服务：没有界面，对外提供接口（HTTP / RPC）。' },
  { id: 'fullstack-web', label: '前后端一体的 Web 应用', what: '前后端一体的 Web 应用：既有页面，也有后端接口和存储。' },
  { id: 'desktop', label: '桌面应用（Electron）', what: '桌面应用：打包成 exe 的程序，界面和本地逻辑都在里面。' },
  { id: 'cli', label: '命令行工具', what: '命令行工具：在终端里跑，读参数和文件、输出结果。' },
  { id: 'library', label: '库 / SDK', what: '库 / SDK：给别人 import 用的代码，不是独立运行的程序。' },
  { id: 'script', label: '脚本（数据处理 / 自动化）', what: '脚本：跑一次干一件事（数据处理、自动化、爬取……），没有服务也没有用户。' },
  { id: 'unknown', label: '判不出来', what: '没找到 package.json、README 或可识别的代码结构，判不出这是什么。' },
];
const KIND_BY_ID = Object.fromEntries(KINDS.map((k) => [k.id, k]));

// 这些目录不算「这个项目的代码」：依赖、构建产物、缓存、运行日志。
const SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', 'coverage', '.next', '.nuxt', '.cache',
  '__pycache__', '.venv', 'venv', 'env', '.idea', '.vscode', 'runs', 'logs', '.workbuddy',
  'target', 'vendor', '.pytest_cache', '.turbo', 'locales',
]);

const CODE_EXT = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.vue', '.svelte', '.py', '.go', '.java', '.rb', '.php', '.cs', '.rs', '.c', '.cpp', '.h']);
const UI_EXT = new Set(['.html', '.htm', '.vue', '.jsx', '.tsx', '.svelte']);

// ① 的引擎（engine/lib/engine.mjs 的 SOURCE_EXTS）到底会读哪些文件 —— 必须跟它对齐。
// 2026-12-18 被用户当场抓包：`H5点球大战` 只有一个 index.html（内联 <script>）+ 几个 mp4/mp3/png，
// 画像的 CODE_EXT 不含 .html → 报「0 个代码文件 …… 灯板大概率是灰的」，可 ① 明明扫得了
// （checkup 实跑：1 个文件 227 行，12 盏灯 6 通过 / 1 不通过 / 5 不确定）。
// 引擎认的范围：.js/.mjs/.cjs/.jsx/.ts/.tsx 整份扫；.html/.htm/.vue 把内联 <script> 抽出来按 JS 扫
// （外链 <script src> / 没有 script 的 html 抽不出东西，引擎记进 skipped）。
const ENGINE_JS_EXT = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx']);
const ENGINE_MARKUP_EXT = new Set(['.html', '.htm', '.vue']);
const INLINE_SCRIPT_RE = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;

// 看一个 HTML / Vue 里有没有「引擎抽得出来」的内联 JS <script>（口径照抄 extractHtmlScripts）。
// 只读内容、不执行；返回 { inline, external, firstLine }，读不了 → null。
function scanMarkupScripts(file) {
  const src = readText(file, 4 * 1024 * 1024);
  if (src == null) return null;
  let inline = 0;
  let external = 0;
  let firstLine = 0;
  INLINE_SCRIPT_RE.lastIndex = 0;
  let m;
  while ((m = INLINE_SCRIPT_RE.exec(src))) {
    const attrs = m[1] || '';
    const body = m[2] || '';
    const type = (attrs.match(/\btype\s*=\s*["']([^"']+)["']/i) || [])[1];
    const isJs = !type
      || /^(module|text\/javascript|application\/javascript|text\/ecmascript)$/i.test(type.trim());
    if (/\bsrc\s*=/i.test(attrs)) external++;
    if (!isJs || !body.trim()) continue;
    inline++;
    if (!firstLine) {
      const start = m.index + m[0].indexOf('>') + 1;
      firstLine = src.slice(0, start).split('\n').length;
    }
  }
  return { inline, external, firstLine };
}
const DATA_EXT = new Set(['.json', '.jsonc', '.ndjson', '.csv', '.xlsx', '.sql', '.db', '.sqlite']);
const DOC_EXT = new Set(['.md', '.markdown', '.txt', '.rst', '.html']);

const MAX_FILES = 4000;          // 只数不算内容，够用
const MAX_DEPTH = 6;
const MAX_GREP_FILES = 120;      // 只读前 N 个源码文件做关键字扫描（不是全量语义分析）
const MAX_GREP_BYTES = 160 * 1024;

function walk(root) {
  const files = [];
  const stack = [{ dir: root, depth: 0 }];
  while (stack.length && files.length < MAX_FILES) {
    const cur = stack.pop();
    let ents;
    try { ents = fs.readdirSync(cur.dir, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      const p = path.join(cur.dir, e.name);
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) continue;
        if (cur.depth >= MAX_DEPTH) continue;
        stack.push({ dir: p, depth: cur.depth + 1 });
      } else if (e.isFile()) {
        files.push(p);
        if (files.length >= MAX_FILES) break;
      }
    }
  }
  return files;
}

// 在文件里找第一条匹配，返回 { file, line, text } —— 证据必须是能点回去看的那一行。
// skipComments：业务关键字只认真代码，不认注释 —— 注释里写一句「这个接口要做退款」
// 不等于它实现了退款（第一次试跑就踩到：工具自己的注释被当成了「这个项目有业务规则」）。
const isCommentLine = (l) => /^\s*(\/\/|\*|\/\*|#|<!--|--)/.test(l);
function findLine(root, file, re, opts = {}) {
  let src;
  try {
    const st = fs.statSync(file);
    if (st.size > MAX_GREP_BYTES) return null;
    src = fs.readFileSync(file, 'utf8');
  } catch { return null; }
  const lines = src.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (opts.skipComments && isCommentLine(lines[i])) continue;
    if (re.test(lines[i])) {
      return { file: path.relative(root, file).split(path.sep).join('/') || path.basename(file), line: i + 1, text: lines[i].trim().slice(0, 140) };
    }
  }
  return null;
}

// 只读文件开头一段：README 动辄几十 KB，整篇读进来只是浪费。
function readHead(file, maxBytes = 16 * 1024) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(maxBytes);
    const n = fs.readSync(fd, buf, 0, maxBytes, 0);
    return buf.slice(0, n).toString('utf8');
  } catch { return null; } finally { try { if (fd != null) fs.closeSync(fd); } catch { /* 关不掉不影响结果 */ } }
}

// ─────────────────────────── 线索定义 ───────────────────────────

// 服务端代码（不是依赖名，是源码里的写法）
const SERVER_PATTERNS = [
  { id: 'node-http', re: /\bhttps?\s*\.\s*createServer\s*\(/, note: '用 Node 的 http 起了服务（createServer）' },
  { id: 'listen', re: /\.\s*listen\s*\(\s*[A-Za-z0-9_"'`$]/, note: '有监听端口的调用（listen）' },
  { id: 'express', re: /\bexpress\s*\(\s*\)/, note: '用了 Express' },
  { id: 'koa', re: /\bnew\s+Koa\s*\(/, note: '用了 Koa' },
  { id: 'fastify', re: /\bfastify\s*\(/i, note: '用了 Fastify' },
  { id: 'hono', re: /\bnew\s+Hono\s*\(/, note: '用了 Hono' },
  { id: 'py-web', re: /\bFastAPI\s*\(|\bFlask\s*\(|@app\.(?:route|get|post)\s*\(/, note: '用了 FastAPI / Flask' },
  { id: 'go-http', re: /\bhttp\.ListenAndServe\b|\bgin\.Default\s*\(/, note: '起了 Go 的 HTTP 服务' },
];

// 依赖名里的强信号
const SERVER_DEPS = ['express', 'koa', 'fastify', 'hono', '@nestjs/core', 'next', 'nuxt', 'socket.io', 'ws'];
const UI_DEPS = ['react', 'react-dom', 'vue', 'svelte', 'preact', 'solid-js', 'vite', 'webpack', 'parcel', 'esbuild', '@angular/core'];
const DB_DEPS = ['better-sqlite3', 'sqlite3', 'sqlite', 'mysql', 'mysql2', 'pg', 'mongoose', 'mongodb', 'redis', 'ioredis', 'prisma', '@prisma/client', 'sequelize', 'typeorm', 'knex', 'drizzle-orm', 'lowdb'];
const ELECTRON_DEPS = ['electron', 'electron-builder'];

// ── 业务面信号：② 的 8 种恶意用户必须有「可钻的东西」 ──
//
// 只看两样**能点名**的东西：① 接口路由（/api/order、/api/refund…）② 表 / 模型名（orders、coupon…）。
// 为什么不全文搜「退款」「优惠券」这类关键字：工具自己的注释、报错文案、测试夹具里
// 全是这些词（实测拿本仓库一跑，6 类全中 —— 命中的是
// 「虚拟支付」报错文案和「鉴权与越权」的说明文字）。关键字撞车上就等于没判。
const ROUTE_PATTERNS = [
  /\b(?:app|router|server|api|r)\s*\.\s*(?:get|post|put|patch|delete|all)\s*\(\s*['"`]([^'"`]+)['"`]/,
  /@\w+\.(?:route|get|post|put|delete)\s*\(\s*['"]([^'"]+)['"]/,
  /\b(?:pathname|path|route)\s*(?:===|==|\.startsWith\s*\()\s*['"`]([^'"`]+)['"`]/,
];
const MODEL_PATTERNS = [
  /\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?[`"[]?([A-Za-z_][A-Za-z0-9_]*)/i,
  /\bmodel\s*\(\s*['"]([^'"]+)['"]/,
  /\bcollection\s*\(\s*['"]([^'"]+)['"]/,
  /\bfrom\s+['"]([^'"]+)['"]\s*[,)]/,          // SQL: FROM orders
];
const BIZ_CATS = [
  { id: 'account', label: '账号 / 登录', re: /(login|signin|sign-in|signup|sign-up|register|auth|session|\buser)/i },
  { id: 'money', label: '支付 / 订单 / 退款', re: /(pay|payment|order|refund|price|checkout|invoice)/i },
  { id: 'coupon', label: '券 / 积分 / 活动', re: /(coupon|claim|promo|points|lottery|activity|seckill|stock)/i },
  { id: 'permission', label: '权限 / 后台 / 导出', re: /(admin|permission|role|export|ban)/i },
  { id: 'complaint', label: '投诉 / 申诉 / 客服', re: /(complaint|appeal|ticket|compensat|feedback)/i },
  { id: 'goods', label: '商品 / 购物车', re: /(product|goods|\bsku\b|cart|item)/i },
];
function bizCatOf(name) {
  for (const c of BIZ_CATS) if (c.re.test(name)) return c;
  return null;
}

// 这些路径里的字不算「这个项目的业务」—— 测试夹具 / 演示数据 / 沙箱 / 文档里的例子。
// 踩过的坑：拿本工具自己（dsh-agent）去画像时，`lib/redteam/sandbox.mjs` 里全是
// 「优惠券 / 订单 / 退款」—— 那是沙箱道具，不是它自己的业务。不排掉就会把工具自己判成电商。
const NON_BIZ_PATH = /(^|\/)(fixtures?|tests?|specs?|__tests__|sandbox|mock|mocks|examples?|samples?|demos?|docs?|selftest|stories|benchmarks?|runs|logs|redteam|reliability)\//i;
// 同类的测试文件（selftest.mjs / *.test.js / *.spec.ts）也不算业务代码。
const NON_BIZ_FILE = /(^|\/)(selftest|.*\.test|.*\.spec)[^/]*$/i;

function readText(file, maxBytes = 200 * 1024) {
  try {
    const st = fs.statSync(file);
    if (st.size > maxBytes) return null;
    return fs.readFileSync(file, 'utf8');
  } catch { return null; }
}

function firstParagraph(text) {
  if (!text) return '';
  const lines = text.split('\n').map((l) => l.trim());
  for (const l of lines) {
    if (!l) continue;
    if (/^#{1,6}\s/.test(l)) continue;
    if (/^[![<|>=-]/.test(l)) continue;      // 图片 / 链接引用 / html / 表格 / 分隔线
    if (/^```/.test(l)) continue;
    if (l.length < 6) continue;
    return l.replace(/[*_`]/g, '').slice(0, 140);
  }
  return '';
}

function readmeTitle(text) {
  if (!text) return '';
  for (const l of text.split('\n')) {
    const m = /^#\s+(.+?)\s*#*\s*$/.exec(l.trim());
    if (m) return m[1].replace(/[*_`]/g, '').slice(0, 80);
  }
  return '';
}

// ── 打包后的 Electron 安装目录（不是源码）──
//
// 2026-12-18 真实踩到：用户选了 `…\Programs\douya-claw`（豆芽 CLAW 的安装目录 —— Electron 打包产物：
// 豆芽CLAW.exe + resources\app.asar + resources\python-runtime + LICENSE.electron.txt），
// 第一版判成了「静态页 / 单页小应用」—— 因为安装目录里没有 package.json / electron/main.js
// （都在 app.asar 里），扫到的 96 个 html 来自 resources\skills，2663 个代码文件里 2566 个是
// python-runtime 的库。挂错号的活儿，最后挂到自己头上了。
//
// 识别依据（通用特征，不认产品名）：resources\*.asar + 顶层 *.exe / chrome_*.pak / LICENSE.electron.txt。
// 认出后：kind = desktop；① 判「不确定」并说明「这是安装目录，源码在 asar 里，① 读不到」。
function readAsarIndex(asarFile) {
  // 只读 asar 头的 JSON 索引（不解包、不执行）：看顶层目录结构，够说清「里面有没有主进程 / 界面」
  //
  // ⚠ Electron 主进程给 fs 打了 asar 补丁：`fs.openSync('…/app.asar')` 会被当成「打开 asar 归档（目录）」
  // 直接失败 → 安装版里 note 退成「读不了 ASAR 索引」（纯 node 下反而正常）。读 asar 文件本身要先把补丁关掉：
  // process.noAsar = true（Electron 自带开关；纯 node 里只是个普通属性，无副作用）。
  const prevNoAsar = process.noAsar;
  try {
    process.noAsar = true;
    const fd = fs.openSync(asarFile, 'r');
    try {
      const b = Buffer.alloc(16);
      fs.readSync(fd, b, 0, 16, 0);
      const jsonLen = b.readUInt32LE(12);
      if (!jsonLen || jsonLen > 8 * 1024 * 1024) return null;
      const jb = Buffer.alloc(jsonLen);
      fs.readSync(fd, jb, 0, jsonLen, 16);
      const h = JSON.parse(jb.toString('utf8'));
      const top = Object.keys(h.files || {});
      const dirs = {};
      for (const t of top) {
        const e = h.files[t];
        if (e && e.files) dirs[t] = Object.keys(e.files).slice(0, 12);
      }
      return { top: top.slice(0, 12), dirs, total: top.length };
    } finally {
      try { fs.closeSync(fd); } catch { /* 关不掉不影响读取结果 */ }
    }
  } catch { return null; }
  finally { process.noAsar = prevNoAsar; }
}

function detectInstalledElectron(root) {
  const resDir = path.join(root, 'resources');
  let asar = null;
  try {
    for (const n of fs.readdirSync(resDir)) {
      if (n.toLowerCase().endsWith('.asar')) { asar = path.join(resDir, n); break; }
    }
  } catch { /* 没有 resources 目录 */ }
  const hasLic = fs.existsSync(path.join(root, 'LICENSE.electron.txt'));
  const hasPak = fs.existsSync(path.join(root, 'chrome_100_percent.pak')) || fs.existsSync(path.join(root, 'resources.pak'));
  let exe = null;
  try {
    exe = fs.readdirSync(root).find((n) => /\.exe$/i.test(n)) || null;
  } catch { /* 读不了根目录：按没特征处理 */ }
  if (!((asar && (exe || hasPak)) || (hasLic && (hasPak || asar)))) return null;
  return { asar, exe, hasLic, hasPak };
}

/**
 * 给一个目录做「第 0 步 · 这是什么」。
 *
 * @param {string} target 项目目录（绝对或相对路径，内部 resolve）
 * @param {{kind?: string}} opts  kind = 用户手动选的类型（覆盖自动判定，source 记 'manual'）
 */
export function profileTarget(target, opts = {}) {
  const root = path.resolve(target);
  const files = walk(root);
  const relAll = files.map((f) => path.relative(root, f).split(path.sep).join('/'));
  const inst = detectInstalledElectron(root);
  const hitMax = files.length >= MAX_FILES;

  // ── 文件构成 ──
  const extCount = {};
  for (const f of files) {
    const e = path.extname(f).toLowerCase();
    extCount[e] = (extCount[e] || 0) + 1;
  }
  const codeFiles = files.filter((f) => CODE_EXT.has(path.extname(f).toLowerCase()));
  const uiFiles = files.filter((f) => UI_EXT.has(path.extname(f).toLowerCase()));
  const pyFiles = codeFiles.filter((f) => path.extname(f).toLowerCase() === '.py');

  // ── ① 能查的代码文件（跟引擎口径对齐，不是「有几种扩展名」）──
  const jsFiles = files.filter((f) => ENGINE_JS_EXT.has(path.extname(f).toLowerCase()));
  const markupFiles = files.filter((f) => ENGINE_MARKUP_EXT.has(path.extname(f).toLowerCase()));
  const markupSorted = markupFiles
    .slice()
    .sort((a, b) => {
      const da = path.relative(root, a).split(path.sep).length;
      const db = path.relative(root, b).split(path.sep).length;
      return da - db || a.localeCompare(b);
    });
  const markupScan = markupSorted.slice(0, MAX_GREP_FILES);
  const markupTruncated = markupFiles.length > markupScan.length;
  const inlineMarkup = [];      // 有内联 JS <script> 的 html / vue（① 抽出来真能查）
  let externalOnlyMarkup = 0;   // 只有外链 <script src> 的
  let bareMarkup = 0;           // 没有 <script> 的
  let markupUnreadable = 0;
  for (const f of markupScan) {
    const info = scanMarkupScripts(f);
    if (!info) { markupUnreadable++; continue; }
    if (info.inline > 0) {
      inlineMarkup.push({ file: f, rel: path.relative(root, f).split(path.sep).join('/'), inline: info.inline, line: info.firstLine });
    } else if (info.external > 0) externalOnlyMarkup++;
    else bareMarkup++;
  }
  const engineCodeFiles = jsFiles.length + inlineMarkup.length;
  const inlineSet = new Set(inlineMarkup.map((m) => m.file));
  // 扩展名像代码、但 ① 的引擎不会读的（.py/.go/.rs…、没有 <script> 的 .vue）—— 如实算「认不了」，不冒充能查
  const otherCodeCount = codeFiles.filter((f) => !ENGINE_JS_EXT.has(path.extname(f).toLowerCase()) && !inlineSet.has(f)).length;

  // ── package.json ──
  const pkgFile = path.join(root, 'package.json');
  let pkg = null;
  let pkgRaw = null;
  if (files.includes(pkgFile)) {
    pkgRaw = readText(pkgFile);
    try { pkg = pkgRaw ? JSON.parse(pkgRaw) : null; } catch { pkg = null; }
  }
  const deps = {};
  if (pkg) {
    Object.assign(deps, pkg.dependencies || {}, pkg.devDependencies || {}, pkg.peerDependencies || {});
  }
  const depNames = Object.keys(deps);
  const hasPkg = !!pkg;
  const hasBin = !!(pkg && (typeof pkg.bin === 'string' || (pkg.bin && typeof pkg.bin === 'object' && Object.keys(pkg.bin).length)));
  const hasBuild = depNames.some((d) => ['vite', 'webpack', 'parcel', 'esbuild', 'rollup', 'next', 'nuxt', '@angular/core'].includes(d));

  // ── README ──
  let readmeFile = null;
  for (const cand of ['README.md', 'readme.md', 'README.MD', 'Readme.md', 'README', 'README.txt', 'readme.txt']) {
    const p = path.join(root, cand);
    if (files.includes(p)) { readmeFile = p; break; }
  }
  const readmeRaw = readmeFile ? readHead(readmeFile, 24 * 1024) : null;
  const rTitle = readmeTitle(readmeRaw);
  const rLead = firstParagraph(readmeRaw);

  // ── 源码扫描（受限：最多 MAX_GREP_FILES 个文件，根目录优先）──
  const grepFiles = codeFiles
    .slice()
    .sort((a, b) => {
      const da = path.relative(root, a).split(path.sep).length;
      const db = path.relative(root, b).split(path.sep).length;
      return da - db || a.localeCompare(b);
    })
    .slice(0, MAX_GREP_FILES);

  const serverHits = [];
  for (const pat of SERVER_PATTERNS) {
    if (serverHits.some((h) => h.id === pat.id)) continue;
    for (const f of grepFiles) {
      const hit = findLine(root, f, pat.re);
      if (hit) { serverHits.push({ ...hit, id: pat.id, note: pat.note }); break; }
    }
  }
  const serverDepHits = SERVER_DEPS.filter((d) => d in deps);

  const dbDepHits = DB_DEPS.filter((d) => d in deps);
  let persistHit = null;
  for (const f of grepFiles) {
    const h = findLine(root, f, /\b(writeFileSync|appendFileSync|createWriteStream)\s*\(/);
    if (h) { persistHit = h; break; }
  }

  // 业务面：路由 + 表 / 模型名（按类别去重，最多各留 3 条证据）
  const bizHits = [];
  const seenCat = new Set();
  const routeFiles = grepFiles.filter((f) => {
    const rel = path.relative(root, f).split(path.sep).join('/');
    return !NON_BIZ_PATH.test(rel) && !NON_BIZ_FILE.test(rel);
  });
  for (const f of routeFiles) {
    let src;
    try { if (fs.statSync(f).size > MAX_GREP_BYTES) continue; src = fs.readFileSync(f, 'utf8'); } catch { continue; }
    const lines = src.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const ln = lines[i];
      if (isCommentLine(ln)) continue;
      let name = null;
      for (const re of ROUTE_PATTERNS) { const m = re.exec(ln); if (m) { name = m[1]; break; } }
      if (name) {
        const cat = bizCatOf(name);
        if (cat && !seenCat.has(cat.id)) {
          seenCat.add(cat.id);
          bizHits.push({ id: cat.id, label: cat.label, via: 'route', file: path.relative(root, f).split(path.sep).join('/'), line: i + 1, text: ln.trim().slice(0, 120) });
        }
        continue;
      }
      for (const re of MODEL_PATTERNS) {
        const m = re.exec(ln);
        if (!m) continue;
        const cat = bizCatOf(m[1]);
        if (cat && !seenCat.has(cat.id)) {
          seenCat.add(cat.id);
          bizHits.push({ id: cat.id, label: cat.label, via: 'model', file: path.relative(root, f).split(path.sep).join('/'), line: i + 1, text: ln.trim().slice(0, 120) });
        }
        break;
      }
    }
  }

  const electronDep = ELECTRON_DEPS.some((d) => d in deps);
  const electronMain = files.some((f) => /(^|\/)electron\/(main|index)\.(c|m)?js$/.test(path.relative(root, f).split(path.sep).join('/'))) || files.some((f) => path.basename(f) === 'electron-builder.yml');
  const miniProgram = files.some((f) => /(^|\/)project\.config\.json$/.test(path.relative(root, f).split(path.sep).join('/'))) || files.some((f) => { if (path.basename(f) !== 'app.json') return false; const t = readText(f, 40 * 1024); return !!t && /"pages"\s*:/.test(t); });

  const hasServer = serverHits.length > 0 || serverDepHits.length > 0;
  const hasUi = uiFiles.length > 0 || depNames.some((d) => UI_DEPS.includes(d));

  // ── 分类 ──
  let kind = 'unknown';
  if (inst) kind = 'desktop';
  else if (electronDep || electronMain) kind = 'desktop';
  else if (miniProgram) kind = 'miniprogram';
  else if (hasServer && hasUi) kind = 'fullstack-web';
  else if (hasServer) kind = 'backend-api';
  else if (hasUi && hasBuild) kind = 'frontend-spa';
  else if (hasUi) kind = 'static-page';
  else if (hasPkg && hasBin) kind = 'cli';
  else if (hasPkg) kind = 'library';
  else if (pyFiles.length > 0) kind = 'script';
  else if (codeFiles.length === 0) kind = 'unknown';
  else kind = 'unknown';

  const autoKind = kind;
  // 用户手选：只换 kind（判定跟着 kind 走），并如实记 source=manual。
  const manual = typeof opts.kind === 'string' && KIND_BY_ID[opts.kind] && opts.kind !== autoKind;
  if (manual) kind = opts.kind;
  const K = KIND_BY_ID[kind] || KIND_BY_ID.unknown;

  // ── 「这是什么」一句话：优先 package.json description → README 首段 → 按类型的默认话 ──
  let what = K.what;
  let whatFrom = `按类型（${K.label}）`;
  if (inst) {
    const parts = [];
    if (inst.exe) parts.push(inst.exe);
    if (inst.asar) parts.push(`resources/${path.basename(inst.asar)}`);
    what = `Electron 打包后的安装目录${parts.length ? `（${parts.join(' + ')}）` : ''}：不是源码目录 —— 真正的代码在 ${inst.asar ? 'app.asar 里，① 读不到' : '安装包里'}，要扫源码请选项目源目录。`;
    whatFrom = '安装目录特征（*.asar / *.pak / LICENSE.electron.txt）';
  } else if (pkg && typeof pkg.description === 'string' && pkg.description.trim()) {
    what = `${pkg.description.trim()}`;
    whatFrom = 'package.json 的 description';
  } else if (rLead) {
    what = rLead;
    whatFrom = readmeFile ? path.basename(readmeFile) : 'README';
  }

  // ── 适用性 ──
  const ok = (why) => ({ state: 'ok', why });
  const na = (why) => ({ state: 'na', why });
  const unsure = (why) => ({ state: 'unsure', why });

  // ① 代码体检：扫代码的，什么代码项目都能扫 —— 但「能扫」要以引擎真会读的文件为准
  //（.js/.ts/.jsx/.tsx + HTML/Vue 里的内联 <script>），不能拿「扩展名算不算代码」糊弄。
  let engineering;
  if (inst) {
    // 安装目录：① 扫的是运行时和依赖，不是用户的源码 —— 不冒充「能扫」
    engineering = unsure(`这是打包后的安装目录：扫这一层扫到的 ${files.length} 个文件是安装产物 / 运行时（不是你的源码）${inst.asar ? `；真正的代码在 ${path.relative(root, inst.asar).split(path.sep).join('/')} 里，① 读不到 asar` : ''}。要扫源码请选项目源目录。`);
  } else if (engineCodeFiles === 0) {
    if (markupFiles.length > 0) {
      if (externalOnlyMarkup > 0) {
        engineering = unsure(`目录里有 ${markupFiles.length} 个 HTML/Vue，但 <script> 都是外链（src=…）或模板 —— ① 只查 .js/.ts 文件和 HTML 里的内联 <script>，这里没有它能查的代码（灯板大概率是灰的）。`);
      } else if (markupUnreadable > 0) {
        engineering = unsure(`目录里有 ${markupFiles.length} 个 HTML/Vue，但有 ${markupUnreadable} 个读不了内容（太大 / 权限）—— 判不准有没有内联 <script>，① 会照跑。`);
      } else {
        engineering = unsure(`目录里有 ${markupFiles.length} 个 HTML/Vue，但里面没有内联 <script>（只有标签 / 样式）—— ① 没有可查的代码，灯板大概率是灰的。`);
      }
    } else if (codeFiles.length > 0) {
      engineering = unsure(`扫到 ${codeFiles.length} 个代码文件，但都不是 ① 认的那些（它查 .js/.mjs/.cjs/.jsx/.ts/.tsx，以及 HTML/Vue 里的内联 <script>）—— ① 会照跑，但灯板大概率是灰的。`);
    } else {
      engineering = unsure('目录里没扫到代码文件（0 个 .js/.ts/.html…）：① 会照跑，但灯板大概率是灰的。');
    }
  } else {
    const bits = [];
    if (inlineMarkup.length) {
      const names = inlineMarkup.slice(0, 2).map((m) => `${m.rel} 里的内联 <script>`).join('、');
      bits.push(`含 ${names}${inlineMarkup.length > 2 ? ` 等 ${inlineMarkup.length} 个` : ''}`);
    }
    engineering = ok(`扫你选的目录：${files.length} 个文件，其中 ${engineCodeFiles} 个 ① 能查的代码文件${bits.length ? `（${bits.join('；')}）` : ''}。`);
  }

  // 人改了类型就以人为准：手选「后端 / 全栈」按有服务端算（即使没扫到服务端代码），
  // 手选成别的类型就按没有服务端算（即使扫到了 createServer —— 可能是别的用途）。
  const manualServerKind = kind === 'backend-api' || kind === 'fullstack-web';
  const serverLike = manual ? manualServerKind : hasServer;
  const manualServer = manual && manualServerKind && !hasServer;
  const manualNote = manual ? '（按你手选的类型）' : '';

  // ② 业务漏洞攻击：要「有人能被薅」—— 有后端接口 + 至少 2 类业务规则信号。
  const bizNames = bizHits.map((b) => b.label);
  let redteam;
  if (kind === 'unknown') {
    redteam = unsure('判不出来这是什么，② 对你有没有用不确定 —— 你可以自己决定跑不跑。');
  } else if (serverLike) {
    if (bizHits.length >= 2) {
      redteam = ok(`有后端接口，扫到 ${bizHits.length} 类能钻的业务面（${bizNames.join('、')}）—— 才谈得上越权 / 刷单 / 退款这些钻空子。`);
    } else if (bizHits.length === 1) {
      redteam = unsure(`有后端，但只扫到 1 类业务面（${bizNames[0]}），是不是真有「能薅的东西」判不准 —— 由你决定。`);
    } else if (manualServer) {
      redteam = unsure('你手选了「' + K.label + '」，但没扫到账号 / 订单 / 退款 这类业务接口或数据表 —— ② 有没有用由你判断。');
    } else {
      redteam = na('有后端，但没扫到账号 / 订单 / 退款 / 券 这类业务接口或数据表 —— ② 的 8 种恶意用户没有可钻的东西。');
    }
  } else {
    const whyByKind = {
      'static-page': '静态页没有后端接口，也没有账号 / 订单 / 退款这些能被钻的业务规则 —— ② 的剧本（越权、改价、刷单、领券）在这里无从谈起。',
      'frontend-spa': '纯前端（没有后端接口）：没有账号体系、没有交易、没有可被薅的权益 —— ② 的剧本在它身上不成立。',
      miniprogram: '小程序只有前端（没看到云函数 / 后端接口）：没有可被钻的业务后端。',
      cli: '命令行工具：没有「用户」这一侧，也没有可被薅的权益。',
      library: '库 / SDK：不是一套有用户和交易的系统。',
      script: '脚本：没有用户、没有线上业务规则。',
      desktop: '桌面应用：没有对外接口、没有用户账户体系（若它内置网络服务，可以手改类型）。',
      unknown: '判不出这是什么。',
    };
    redteam = na(whyByKind[kind] || '没有后端、没有业务规则 —— ② 的剧本不成立。');
  }

  // ③ 故障演练：要「有服务端状态」—— 服务、存储、外部依赖，挂了才会乱。
  let reliability;
  if (kind === 'unknown') {
    reliability = unsure('判不出来这是什么，③ 对你有没有用不确定 —— 由你决定。');
  } else if (serverLike) {
    const bits = [];
    if (serverHits[0]) bits.push(serverHits[0].note);
    else if (serverDepHits.length) bits.push(`用了 ${serverDepHits[0]}`);
    if (dbDepHits.length) bits.push(`存储依赖 ${dbDepHits[0]}`);
    else if (persistHit) bits.push(`有落盘写入（${persistHit.file}:${persistHit.line}）`);
    reliability = ok(`有服务端${bits.length ? '（' + bits.join('；') + '）' : ''}：服务挂了、数据库断了、支付超时这些故障对它成立。${manualNote}`);
  } else {
    const whyByKind = {
      'static-page': '纯静态页：没有服务端、没有数据库 / 队列 / 支付 —— ③ 的 7 个故障（服务挂、数据库断、支付超时…）在它身上不存在。',
      'frontend-spa': '纯前端：没有服务端状态（数据在浏览器里）—— 「服务挂了、数据库断了」对它不成立。',
      miniprogram: '小程序前端（没看到后端 / 云函数）：没有服务端状态可断。',
      cli: '命令行工具：跑完就结束，没有「服务」也没有「运行中的状态」可断。',
      library: '库 / SDK：没有被部署成服务，没有运行中的状态。',
      script: '脚本：跑完就结束，没有服务端状态。',
      desktop: '桌面应用：没有对外服务（若内置本地服务，可以手改类型）。',
      unknown: '判不出这是什么。',
    };
    reliability = na(whyByKind[kind] || '没有服务端状态 —— ③ 的故障在它身上不成立。');
  }

  // ── 依据（给人看的证据，不是日志）──
  const evidence = [];
  if (inst) {
    if (inst.exe) evidence.push({ file: inst.exe, line: 0, note: 'Electron 主程序（打包后的安装产物，不是源码）' });
    if (inst.asar) {
      const ai = readAsarIndex(inst.asar);
      const relAsar = path.relative(root, inst.asar).split(path.sep).join('/');
      let note = 'Electron 打包产物（读不了 ASAR 索引）';
      if (ai) {
        const bits = [`顶层 ${ai.total} 项`];
        if (ai.dirs.src) bits.push(`src/ → ${ai.dirs.src.slice(0, 4).join(' / ')}`);
        if (ai.dirs.dist) bits.push(`dist/ → ${ai.dirs.dist.slice(0, 4).join(' / ')}`);
        else if (ai.dirs.renderer) bits.push(`renderer/ → ${ai.dirs.renderer.slice(0, 4).join(' / ')}`);
        note = `ASAR 索引（没解包）：${bits.join('；')} —— 源码在这个包里，① 读不到`;
      }
      evidence.push({ file: relAsar, line: 0, note });
    }
    if (inst.hasLic) evidence.push({ file: 'LICENSE.electron.txt', line: 0, note: 'Electron 运行时许可文件 → 这是 Electron 打包的应用' });
    if (inst.hasPak) evidence.push({ file: 'chrome_100_percent.pak', line: 0, note: 'Chromium / Electron 资源包' });
  }
  if (pkg) {
    const dl = pkgRaw ? pkgRaw.split('\n').findIndex((l) => /"description"\s*:/.test(l)) : -1;
    evidence.push({ file: 'package.json', line: dl >= 0 ? dl + 1 : 1, note: `name = ${pkg.name || '（没写）'}${pkg.description ? '；description 有写' : ''}` });
  }
  if (readmeFile) evidence.push({ file: path.relative(root, readmeFile).split(path.sep).join('/'), line: 1, note: rTitle ? `README 标题：${rTitle}` : 'README（有，没取到标题）' });
  if (serverHits[0]) evidence.push({ ...serverHits[0] });
  else if (serverDepHits.length) evidence.push({ file: 'package.json', line: 1, note: `依赖里有 ${serverDepHits[0]}（服务端框架）` });
  if (dbDepHits.length) evidence.push({ file: 'package.json', line: 1, note: `依赖里有 ${dbDepHits[0]}（存储）` });
  if (electronDep) evidence.push({ file: 'package.json', line: 1, note: '依赖里有 electron' });
  if (miniProgram) evidence.push({ file: 'project.config.json / app.json', line: 1, note: '小程序工程文件' });
  for (const b of bizHits.slice(0, 4)) evidence.push({ file: b.file, line: b.line, note: `业务面（${b.via === 'route' ? '接口' : '表/模型'}）· ${b.label}：${b.text}` });
  for (const m of inlineMarkup.slice(0, 2)) evidence.push({ file: m.rel, line: m.line, note: `HTML 里有内联 <script>（${m.inline} 段）→ ① 会把它抽出来按 JS 查，报的行号就是原文行号` });
  const htmlN = (extCount['.html'] || 0) + (extCount['.htm'] || 0);
  const jsN = jsFiles.length;
  evidence.push({ file: '（文件构成）', line: 0, note: `共 ${files.length} 个文件${hitMax ? '（已到 4000 上限，实际更多）' : ''}：① 能查 ${engineCodeFiles} 个（JS/TS ${jsN} 个${inlineMarkup.length ? ` + HTML/Vue 里带内联 <script> 的 ${inlineMarkup.length} 个` : ''}）· ① 认不了的其他代码 ${otherCodeCount} 个（如 PY ${extCount['.py'] || 0}）· HTML ${htmlN} 个${markupTruncated ? '（HTML/Vue 只看了前 120 个）' : ''}` });
  if (evidence.length === 0) evidence.push({ file: '（空）', line: 0, note: `目录里 ${files.length} 个文件，没找到 package.json / README / 可识别源码` });

  // 置信度：有 package.json 或明确的服务端证据 → high；只有文件结构 → medium；判不出 → low
  let confidence = 'low';
  if (kind !== 'unknown') confidence = (pkg || serverHits.length > 0 || electronDep || miniProgram || inst) ? 'high' : 'medium';
  if (manual) confidence = 'high';   // 人定的，以人为准

  return {
    schema: 'xifu-profile/1',
    target: root,
    generatedAt: new Date().toISOString(),
    kind,
    kindLabel: K.label,
    autoKind,
    kindOptions: KINDS.map((k) => ({ id: k.id, label: k.label })),
    source: manual ? 'manual' : 'auto',
    what,
    whatFrom,
    confidence,
    evidence,
    applicable: { engineering, redteam, reliability },
    signals: {
      files: files.length,
      codeFiles: codeFiles.length,
      engineCodeFiles,
      inlineScripts: inlineMarkup.length,
      uiFiles: uiFiles.length,
      hasPkg,
      hasBin,
      hasBuild,
      hasServer,
      hasUi,
      serverHits: serverHits.map((h) => ({ id: h.id, file: h.file, line: h.line })),
      serverDeps: serverDepHits,
      dbDeps: dbDepHits,
      bizCats: bizHits.map((b) => b.id),
      bizHits: bizHits.length,
      bizDetail: bizHits.map((b) => ({ id: b.id, via: b.via, file: b.file, line: b.line })),
      electron: electronDep || electronMain || !!inst,
      installedElectron: !!inst,
      miniprogram: miniProgram,
    },
    note: '这是静态线索（读文件、匹配关键字）做的分诊，不是把项目跑起来看；判错了可以手改类型。',
  };
}
