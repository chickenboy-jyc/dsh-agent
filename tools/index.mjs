// 工具层：每个工具都是「声明 + 执行 + 出参规格」三件套。
//
// 声明（schema）给入参校验用，出参规格（resultSpec）给出参可信度校验用。
// 少任何一件，工具就只是"能调通"，不是"可信"。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

// 引擎放哪：仓库自带的 engine/（唯一的引擎，不再有环境变量绕道 —— 见 bin/selftest.mjs 头部）。
//
// 这里原来有两层错，都表现为"我本地能跑，别人 clone 下来跑不了"：
//   1. 路径指向仓库外的 ../../shipcheck —— 别人根本没有这个目录
//   2. 用顶层静态 import —— 模块加载阶段就炸，环境变量根本来不及生效
//      （那个变量写在 import 之后，救不了已经抛出的 ERR_MODULE_NOT_FOUND）
// 现在：路径固定为仓库内 engine/ + 用动态 import，两个问题一起没了。
const ENGINE = path.resolve(HERE, '../engine');

let engineMod = null;
async function engine() {
  if (engineMod) return engineMod;
  const p = path.join(ENGINE, 'lib', 'engine.mjs');
  if (!fs.existsSync(p)) {
    throw new Error(
      `扫描引擎不存在：${p}\n`
      + '处理方式：确认仓库完整（engine/ 目录必须跟着一起在）。',
    );
  }
  engineMod = await import(pathToFileURL(p).href);
  return engineMod;
}

// 保持原来的调用写法：scan / loadRules 都是异步取模块，所以这里包一层。
async function scan(...args) { return (await engine()).scan(...args); }
async function loadRules(...args) { return (await engine()).loadRules(...args); }

// 抛错必须带 code。
//
// 实测踩到：`path 不存在` 抛的是裸 Error（没有 code），而 guards.mjs 里那张
// ARG_LIKE 表已经写着 PATH_NOT_FOUND —— 表写得再全，抛的人不填字段就等于没写。
// 结果这条落到 TOOL_ERROR → 归类"工具坏" → 重试一次（参数一样，必然还错）→
// 报告写"工具执行报错"，还多出一条"这个域没查到"的缺口。
// 一个我自己造出来的假缺口。参数错就是参数错，得让下游一眼认出来。
function argError(msg, code) {
  const e = new Error(msg);
  e.code = code;
  return e;
}

function ensureFile(p) {
  if (!fs.existsSync(p)) throw argError(`路径不存在：${p}`, 'PATH_NOT_FOUND');
  const st = fs.statSync(p);
  if (!st.isFile() && !st.isDirectory()) throw argError(`不是文件也不是目录：${p}`, 'INVALID_ARG');
  if (st.isFile() && st.size > 20 * 1024 * 1024) {
    throw argError(`文件过大（${Math.round(st.size / 1048576)}MB）：${p}`, 'INVALID_ARG');
  }
  return p;
}

// 有些工具要的是"一个文件"，不是"一棵树"。
// 之前不分：编排把目录塞给 impact_of_change，impact.mjs 里 readFileSync(目录)
// 抛 EISDIR，域失败，报告上写"工具执行报错" —— 看着像工具坏了，其实是参数错了。
// 参数错要拦在入参这一层，还得说清楚"这里要文件不要目录"，不然下一个人照样填目录。
function ensureIsFile(p) {
  ensureFile(p);
  const st = fs.statSync(p);
  if (!st.isFile()) {
    // 带上 code，出参校验才认得出这是"参数错"而不是"工具坏"。
    // 少了这一行，报告会告诉你"工具执行报错"，于是你去修一个没坏的工具。
    throw argError(`这里要的是单个文件，不是目录：${p}`, 'NOT_A_FILE');
  }
  return p;
}

export const TOOLS = [
  {
    id: 'scan_rules',
    desc: '对指定路径跑工程化静态扫描，返回分级问题清单。可限定只跑某条规则。',
    // 路径语义：这棵树的根。扫描本来就该从根往下走，
    // 所以编排可以无条件把 target 注进来（模型给什么都会被覆盖）。
    pathScope: 'root',
    schema: {
      type: 'object',
      properties: {
        // minLength 只用来挡空串。路径合不合法靠 ensureFile 的存在性检查，
        // 不靠长度 —— 之前写的 minLength: 3 把 "." 和 ".." 这类合法相对路径挡掉了，
        // 实测：目标填 "." 时五个域全部"入参不合法：TOO_SHORT"，
        // 报告上看着像"这些检查都跑不了"，实际是校验器自己把合法输入拒了。
        // 校验过严和过松一样有害：过松让脏数据流下去，过严让工具直接不可用。
        path: { type: 'string', minLength: 1 },
        only: { type: 'array', items: { type: 'string' }, minItems: 1 },
        max: { type: 'integer' },
      },
      required: ['path'],
    },
    // allowEmpty：这个工具的"0 条"是结论，不是缺数据。
    // 但要靠 meta.executed 自证（规则真的加载了、文件真的扫了、没有规则报错），
    // 否则工具崩掉的那种空也会被当成"这块没问题"——那是最坏的一种假阴性。
    resultSpec: { expectShape: 'array', allowEmpty: true },
    async run({ path: p, only, max }) {
      ensureFile(p);
      // 规则名不存在，是"参数错"，不是"工具坏"。
      // 两者修法完全相反：一个去改模型给的参数，一个去修工具本身。
      // 所以这里不 throw，而是返回带 code 的结构化错误，让出参校验能分开。
      if (Array.isArray(only) && only.length) {
        const known = new Set((await loadRules(null)).map(r => r.id));
        const bad = only.filter(o => !known.has(o));
        if (bad.length) {
          return {
            error: `规则不存在：${bad.join(',')}`,
            code: 'RULE_NOT_FOUND',
            hint: `可用规则：${[...known].join(', ')}`,
          };
        }
      }
      const res = await scan([p], { only });
      const list = res.findings.slice(0, max || 500);
      const ruleErrors = res.ruleErrors || [];

      // 没扫的文件必须交出去。
      //
      // 这是自查时发现的：按产物跳过 486 个文件，这件事只留在返回值里，
      // 报告上一个字都没有 —— 工具对自己犯了它要抓的那个毛病（静默）。
      // 跳过本身合理（压缩产物上没结论），但"跳了多少、为什么"必须看得见，
      // 否则用户以为"扫过全部，只有这些问题"。
      const sk = res.skipped || [];
      const byReason = {};
      for (const s of sk) {
        const k = s.reason.replace(/\d+(\.\d+)?/g, 'N');
        byReason[k] = (byReason[k] || 0) + 1;
      }

      return {
        fetchedAt: new Date().toISOString(),
        data: list,
        meta: {
          summary: res.summary,
          verdict: res.verdict && res.verdict.line,
          ruleErrors,
          files: res.files,
          total: res.findings.length,
          truncated: res.findings.length > (max || 500),
          skippedFiles: sk.length,
          skippedByReason: byReason,
          // 自证：真的扫了文件、真的没规则报错 → 这个「0 条」可信
          executed: Array.isArray(res.files) ? res.files.length > 0 && ruleErrors.length === 0
            : typeof res.files === 'number' ? res.files > 0 && ruleErrors.length === 0
            : ruleErrors.length === 0,
        },
      };
    },
  },

  {
    id: 'impact_of_change',
    // 描述里必须写死参数语义。原来只写"给出改动行落在哪些函数里"，
    // 模型读不出"path 得是一个文件"，于是把整个项目目录填进来，
    // 工具回 NOT_A_FILE，域失败，报告说"这是本次最主要的缺口"。
    // 模型看不到 pathScope 这种代码里的字段，能看到只有这段 desc —— 所以要写在能看见的地方。
    desc: '给出改动行落在哪些函数里，以及这些函数的体量（行数/return/分支/catch）。'
      + '用来判断"哪条分支可能没跑过"。注意：path 必须是**单个文件**，lines 是这个文件里的具体行号；'
      + '给它一个目录没法算（改动行必然属于某个文件）。',
    // 路径语义：根之下的**某个文件**。不能注入 target ——
    // 因改动行必然属于具体文件，给目录它没法算。
    pathScope: 'inside',
    schema: {
      type: 'object',
      properties: {
        path: { type: 'string', minLength: 1 },
        lines: { type: 'array', items: { type: 'integer' }, minItems: 1 },
      },
      required: ['path', 'lines'],
    },
    resultSpec: { expectShape: 'array' },
    async run({ path: p, lines }) {
      ensureIsFile(p);
      const { execFileSync } = await import('node:child_process');
      const out = execFileSync(process.execPath, [
        path.join(ENGINE, 'bin', 'impact.mjs'), p, ...lines.map(String),
      ], { encoding: 'utf8', timeout: 60_000 });
      return { fetchedAt: new Date().toISOString(), data: [{ text: out }] };
    },
  },

  {
    id: 'list_rules',
    desc: '列出扫描器当前有哪些规则，以及每条规则能证明什么、不能证明什么。',
    schema: { type: 'object', properties: {}, required: [] },
    resultSpec: { expectShape: 'array' },
    async run() {
      const rules = await loadRules(null);
      return {
        fetchedAt: new Date().toISOString(),
        data: rules.map(r => ({ id: r.id, title: r.title })),
      };
    },
  },

  {
    id: 'scan_external',
    // 为什么要有：本仓库自带的 5 条规则只覆盖"我想到的坑"。语言层面的确定规则
    // （未使用变量、多余转义、可疑写法）有上千条，且有社区维护，自己写是浪费。
    // 实测：接上 oxlint 后在本仓库上多报出 22 条，其中 3 条是自研规则完全看不见的死代码。
    desc: '用成熟的外部检查器（oxlint / eslint）扫一遍，返回归一化后的问题清单。'
      + '这类规则擅长语言层面的确定问题（未使用变量、多余转义、可疑写法），'
      + '和内置 5 条规则（业务语义上的后果）不重叠，互补使用。'
      + '注意：检查器没安装时这一项等于没查，会明确报出来，不会当成"没问题"。',
    pathScope: 'root',
    schema: {
      type: 'object',
      properties: {
        path: { type: 'string', minLength: 1 },
        checker: { type: 'string', enum: ['oxlint', 'eslint'] },
      },
      required: ['path'],
    },
    resultSpec: { expectShape: 'array', allowEmpty: true },
    async run({ path: p, checker }) {
      ensureFile(p);
      const { runExternal } = await import(pathToFileURL(path.join(ENGINE, 'lib', 'external.mjs')).href);
      const { externalIgnoreGlobs } = await import(pathToFileURL(path.join(ENGINE, 'lib', 'engine.mjs')).href);
      const name = checker || 'oxlint';
      // 和灯板用同一份忽略清单（engine 里只定义一份）。
      // 不传的话，这条路会把 node_modules 里 npm 包的错当成"你的项目有问题"，
      // 而灯板那条路传了 —— 同一个项目两条路给出两种结论，那是最难查的一类不一致。
      const r = runExternal(name, p, { ignoreGlobs: externalIgnoreGlobs() });

      // 没跑成必须走 error 通道，让出参校验判成"不可信"——
      // 不许走 data:[] 那条路，否则"工具没装"会被下游读成"0 条 = 干净"。
      if (!r.ok) {
        return {
          error: `${name} 没跑成：${r.reason}`,
          code: 'CHECKER_UNAVAILABLE',
          hint: `安装方式：npm i -D ${name}（或用 npx 免装，首次会联网）`,
        };
      }

      return {
        fetchedAt: new Date().toISOString(),
        data: r.diagnostics,
        meta: {
          checker: name,
          via: r.via,
          scannedFiles: r.scannedFiles,
          rulesLoaded: r.rulesLoaded,
          total: r.diagnostics.length,
          bySeverity: r.summary.bySeverity,
          byRule: r.summary.byRule,
          // 自证：真的扫到了文件 → 这个"0 条"才可信
          executed: r.scannedFiles > 0,
        },
      };
    },
  },
];

// 给"拆域"阶段用的能力目录。
//
// 这里带 rule / tool 两个字段，是主干的一部分，不是注释：
// 域的 id → 真实扫描规则 ID 的映射由**代码固定**，不由模型填。
//
// 为什么必须这么做（实测踩到的坑）：
//   目录里写的是 snake_case（silent_catch），shipcheck 的真实规则 ID 是
//   kebab-case（silent-catch）。模型照着目录把 id 原样塞进 only 参数，
//   于是 scan_rules 报 RULE_NOT_FOUND，两个域直接失败。
//   报告上看起来像"这块代码查不了"，实际是"我在自己的目录里给了错名字"。
//
//   当时的本能反应是给工具加"别名归一"（silent_catch → silent-catch）。
//   这想法是错的：别名表是我猜的，猜对了掩盖模型错，猜错了静默换规则。
//   正确做法是——名字是谁的事就由谁定。域到规则的翻译在编排里做，
//   模型只负责"要查什么"，不负责"用什么规则查"。
export const CATALOG = [
  { id: 'type_misuse',     title: '类型误用',   what: '变量被当成它不可能是的类型用，静态可证必错', rule: 'type-misuse' },
  { id: 'silent_catch',    title: '异常被吞',   what: 'try/catch 里不留痕，失败时线上看不出来',      rule: 'silent-catch' },
  // 单独列一条，因为现代代码的失败大多不走 try：
  // `.catch(() => {})` 把视频播放失败、请求失败全吃掉，界面表现是"卡住"，
  // 而 silent-catch 只看 try/catch，一条都抓不到。
  // 实测代价：一个 H5 小游戏 4 处 `video.play().catch(() => {})`，
  // 目录里没有这条能力 → 五个域全报"未发现" → 判定"能上"。
  { id: 'silent_promise',  title: '异步失败被吞', what: 'promise 的 .catch 空实现或伪装成正常值，失败不留痕', rule: 'silent-promise' },
  { id: 'runaway_function',title: '函数失控',   what: '函数长到无法人工验证',                        rule: 'runaway-function' },
  { id: 'unbounded_cache', title: '缓存无界',   what: '模块级缓存没有 TTL 或上限，可能永远是旧数据',  rule: 'unbounded-cache' },
  { id: 'no_guard',        title: '调用无校验', what: '外部调用之后没有对结果做校验',                 rule: 'no-guard' },
  // 第 13 盏灯对应的域（2026-12-25）：页面发给客户 = 源码也发出去。
  // 不加这条的话，灯板有灯、能力目录没有 —— 自测的「每条规则都要有出口」会红。
  { id: 'page_leak',       title: '页面泄露',   what: '发给浏览器的页面（.html/.vue）注释里带着内部信息：工单号 / 字段名 / 接口 / 踩坑 / 运营数字', rule: 'page-leak' },
  { id: 'change_impact',   title: '改动影响面', what: '这次改的行落在多大的函数里',                   tool: 'impact_of_change' },
];

// 引擎里有、但能力目录里没有对应项的规则。
//
// 这个函数存在的理由，是防一类最坏的结果：**假阴性**。
// 引擎查出了 4 条 high，而目录里没开对应的域，报告就写"能上"——
// 它不报错、不崩溃，结论看起来干干净净，比漏报更危险的地方在于
// 它让人以为查过了。
//
// 所以覆盖关系必须能被检查，而不是靠我记得加。
export async function uncoveredRules() {
  const all = (await loadRules(null)).map(r => r.id);
  const covered = new Set(CATALOG.map(c => c.rule).filter(Boolean));
  return all.filter(r => !covered.has(r));
}

// 域 id → 真实规则 ID（没有对应规则的域返回 null）
export function rulesForCapability(capability) {
  const c = CATALOG.find(x => x.id === capability);
  return c?.rule ? [c.rule] : null;
}

// 域 id → 该域必须使用的工具（不带工具的域返回 null）
export function toolForCapability(capability) {
  return CATALOG.find(x => x.id === capability)?.tool || null;
}
