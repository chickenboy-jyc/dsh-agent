// 外部检查器适配层：把成熟工具的结果接进来，而不是继续自己造规则。
//
// ── 为什么要有这个文件 ─────────────────────────────────────────────
//
// 这个仓库自带 5 条规则（吞异常 / 类型误用 / 函数过长 / 缓存无界 / 调用无校验）。
// 那 5 条是我自己写的，覆盖的是"我想到的坑"。实测在本仓库上跑：
//   自研 5 条 → silent-catch 30 条里我逐条核过，真问题只有 2 条
//   接上 oxlint → 立刻报出 8 条我的规则**完全看不见**的问题
//                （未使用的形参、未使用的导入、多余的转义、prefer-startsWith…）
//
// 这两类问题不重叠。自研规则擅长"业务语义上的后果"，外部检查器擅长
// "语言层面的确定规则"，后者有上千条，而且有社区在维护。继续自研是浪费。
//
// ── 这个文件只做三件事 ──────────────────────────────────────────────
//
// 1. 跑起来（找得到命令、能超时、能杀干净）
// 2. **判断它到底跑成没跑成**（这一件事比跑起来重要得多，见下）
// 3. 把输出归一化成这个仓库的 finding 结构
//
// ── 第 2 件事为什么最重要 ───────────────────────────────────────────
//
// 实测 oxlint 的退出码：
//   有问题（warn）→ 0
//   干净          → 0
//   路径不存在    → 1
//
// 也就是说 **退出码 0 既可能是"没问题"，也可能是"有问题"**，靠它判断成败必然错。
// 所以判"跑成了"只能靠：输出能被解析成预期结构 + 里面确实报了扫过几个文件。
// 否则"工具没装"会被读成"代码很干净"——这正是这台机器存在的理由，
// 它自己绝不许犯。
//
// 同理，工具没装 / 超时 / 输出不是 JSON，都必须成为**明确的不确定因素**，
// 而不是"0 条"。0 条是结论，不确定因素不是结论，两者混起来就等于骗人。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

// 支持的检查器。新增一个只需要加一条：
//   probe: 用来确认"装没装"的命令
//   build: 拼出 argv
//   adapt: 把它的 JSON 变成统一诊断
export const ADAPTERS = {
  oxlint: {
    // 零配置就能跑，Rust 实现，几百条规则。首选。
    desc: 'oxlint（Rust，零配置，eslint/unicorn/typescript 规则合集）',
    probe: ['oxlint', '--version'],
    // 忽略清单必须传进来。
    //
    // 不传的后果实测过（2026-12-11，一个真 Vue 项目）：
    //   不传 → 扫 11213 个文件、34713 条诊断，3 条 error 全落在 node_modules 的 .d.ts 上
    //   传了 → 18 个文件、0 条诊断
    // 也就是说，没传的时候这盏灯红在 npm 包作者写的代码上，而人只会去改自己的项目。
    // 这比"没查"更坏：它给出一个指向错误方向的确定结论。
    build: (dir, opts = {}) => {
      const ignores = Array.isArray(opts.ignoreGlobs) ? opts.ignoreGlobs : [];
      const args = ['oxlint', '--format', 'json'];
      for (const g of ignores) args.push(`--ignore-pattern=${g}`);
      args.push(dir);
      return args;
    },
    // oxlint 的 JSON：{ diagnostics: [...], number_of_files, number_of_rules, ... }
    adapt: (json) => {
      if (!json || !Array.isArray(json.diagnostics)) {
        return { ok: false, reason: '输出里没有 diagnostics 数组，不像 oxlint 的 JSON' };
      }
      // number_of_files 是关键自证字段：它说明工具真的走到文件了。
      // 缺这个字段就分不清"扫了 0 个文件"和"根本没扫"。
      const nf = json.number_of_files;
      const diags = json.diagnostics.map(d => {
        const span = (d.labels && d.labels[0] && d.labels[0].span) || {};
        return {
          rule: `oxlint/${slug(d.code)}`,
          severity: mapSeverity(d.severity),
          file: d.filename || '',
          line: span.line || 0,
          column: span.column || 0,
          message: String(d.message || '').trim(),
          why: String(d.message || '').trim(),
          fix: String(d.help || '').trim() || undefined,
          ref: d.url || undefined,
          source: 'oxlint',
        };
      });
      return { ok: true, diagnostics: diags, scannedFiles: nf, rulesLoaded: json.number_of_rules };
    },
  },

  eslint: {
    // 需要项目里有 eslint.config.*，否则 v9+ 直接报错退出。
    // 保留它是因为很多人项目里已经有配置和自定义规则，接进来能复用。
    desc: 'eslint（需要项目自带的 eslint.config.*）',
    probe: ['eslint', '--version'],
    // eslint 自己会读 .eslintignore 和配置里的 ignores，不需要我们再传一遍 ——
    // 再传就成了"两套忽略规则"，正是上面那个坑的另一半。
    build: (dir) => ['eslint', '--format', 'json', dir],
    // eslint 的 JSON：[{ filePath, messages: [{ruleId,severity,line,message,fix?}], errorCount, ... }]
    adapt: (json) => {
      if (!Array.isArray(json)) return { ok: false, reason: '输出不是数组，不像 eslint 的 JSON' };
      const diagnostics = [];
      for (const f of json) {
        for (const m of f.messages || []) {
          // severity: 1 = warning, 2 = error（数字不是字符串，别搞混）
          diagnostics.push({
            rule: `eslint/${m.ruleId || 'unknown'}`,
            severity: m.severity === 2 ? 'high' : 'medium',
            file: f.filePath || '',
            line: m.line || 0,
            column: m.column || 0,
            message: String(m.message || '').trim(),
            why: String(m.message || '').trim(),
            fix: m.fix ? '有可自动修复的修改建议（eslint --fix）' : undefined,
            source: 'eslint',
          });
        }
      }
      // eslint 的"扫了几个文件"= 数组长度；为 0 说明它没找到任何文件
      return { ok: true, diagnostics, scannedFiles: json.length };
    },
  },
};

function slug(code) {
  // `eslint(no-unused-vars)` → `no-unused-vars`；`typescript(no-explicit-any)` → 同
  const m = String(code || '').match(/^[\w-]+\(([^)]+)\)$/);
  return (m ? m[1] : String(code || 'unknown')).trim();
}

// 外部工具的严重度**不许直接给 critical**。
// 理由：critical 在这个仓库里只有一个含义 —— "静态可证必崩或数据丢失"。
// 外部规则是通用约定，它说 error 不等于"你这行业务必崩"，降一档更诚实。
function mapSeverity(s) {
  const v = String(s || '').toLowerCase();
  if (v === 'error' || v === 'deny' || v === '2') return 'high';
  return 'medium';
}

// 在 PATH 里找一个可执行文件。
//
// 为什么不能直接把 `npx` 交给 execFileSync：
// Windows 上真正的可执行文件叫 `npx.cmd`，而 execFileSync 不走 shell，
// 只认精确文件名。直接传 'npx' 会 ENOENT —— 实测表现为"4 毫秒就失败、退出码 null"，
// 看起来像工具没装，其实是启动方式错了。
//
// 这类错最误导人：它长得像"环境没配好"，而真相是"我调用错了"。
function findOnPath(name) {
  // 顺序很要紧：Windows 上 node 安装目录里同时存在 `npx`（bash 脚本，给 Git Bash 用）
  // 和 `npx.cmd`（给 cmd/Node 用）。**无扩展名那个排在上面就会被选中，然后执行失败**，
  // 报"退出码 null"，看着像环境坏了。实测踩过一次：4~9 毫秒就失败。
  // 所以 Windows 必须 .cmd/.exe/.bat 优先，无扩展名的放最后。
  const exts = process.platform === 'win32' ? ['.cmd', '.exe', '.bat', ''] : [''];
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const ext of exts) {
    for (const d of dirs) {
      const p = path.join(d, name + ext);
      try {
        if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
      } catch { /* 没有权限之类，继续找下一个 */ }
    }
  }
  return null;
}

// 找命令：优先项目本地 node_modules/.bin，其次 PATH 里的（含 Windows 的 .cmd），
// 最后退回 npx 免安装。返回 null 表示这个检查器这台机器上真的用不了。
function resolveCmd(name) {
  const localExt = process.platform === 'win32' ? ['.cmd', ''] : ['', '.cmd'];
  for (const ext of localExt) {
    const local = path.join(process.cwd(), 'node_modules', '.bin', name + ext);
    if (fs.existsSync(local)) return { cmd: local, via: 'node_modules/.bin' };
  }
  const onPath = findOnPath(name);
  if (onPath) return { cmd: onPath, via: 'PATH' };
  const npx = findOnPath('npx');
  if (npx) return { cmd: null, via: 'npx', npx };
  return { cmd: null, via: 'none', npx: null };
}

// 拼出最终要执行的 argv。三种来源（本地 / PATH / npx）都要处理，
// 绝不允许出现"命令名是 'npx' 但其实这里没有 npx"的情况 —— 那会静默失败。
function buildArgv(name, specArgs) {
  const r = resolveCmd(name);
  if (r.cmd) return { argv: [r.cmd, ...specArgs], via: r.via };
  if (r.npx) return { argv: [r.npx, '--yes', `${name}@latest`, ...specArgs], via: 'npx' };
  return { argv: null, via: 'none' };
}

// 执行一个命令，Windows 的 .cmd/.bat 走 shell。
//
// 为什么必须分开处理：Node 22 起（CVE-2024-27980 的修复）不允许
// execFileSync 直接执行 .cmd/.bat，会抛 EINVAL。而 Windows 上 npx / 本地
// node_modules/.bin 下的命令**全是 .cmd**。不特殊处理就永远跑不起来，
// 而且报的是"退出码 null"，看起来像环境问题。
//
// 走 shell 就要自己引号。这里的参数全部由本文件拼出（路径 + 固定 flag），
// 没有外部输入拼进去，所以不存在注入面。
function quoteWin(s) {
  const t = String(s);
  if (!/[\s"&|<>^]/.test(t)) return t;
  return '"' + t.replace(/"/g, '\\"') + '"';
}

// 从 npm 生成的 .cmd shim 里读出它真正要执行的入口。
//
// ── 为什么需要这条路 ────────────────────────────────────────────────
//
// 走 cmd 的时候，cmd 有可能**一个字都不说**就退出：实测（2026-12-11，打包后的服务进程）
// stdout 空、stderr 空、退出码 5。这时候 cmd 没提供任何可用信息 ——
// 一遍遍重试它只是把同一句沉默说两遍。
//
// 而 npm 生成的 shim 最后一行一定是这种形态：
//   "%NODE_EXE%" "%NPX_CLI_JS%" %*
// 把这个入口读出来、直接用 node.exe 跑，就没有 cmd 这一层了。
//
// ── 为什么只在"cmd 完全沉默"时才用 ─────────────────────────────────
//
// shim 里可能有 IF EXIST / FOR /F 在算路径（npx.cmd 就是）。cmd 跑它是**忠实**的，
// 我们读文件是**猜**的。所以有输出的时候一律以 cmd 为准，不要抢它的活。
// 只有在 cmd 什么都不知道的时候，猜一下也远比"退出码 5"有用。
//
// 导出给自测：它解析的是**别人写的** .cmd，形状会变（npm 换一版 shim 模板就变），
// 而它失败起来是完全安静的（返回 null → 放弃第二条路 → 灯继续灰，没有报错）。
export function shimTarget(cmdPath) {
  let txt;
  try { txt = fs.readFileSync(cmdPath, 'utf8'); } catch { return null; }
  const dir = path.dirname(cmdPath);
  const hits = [...txt.matchAll(/%~dp0([^"\r\n]*?\.(?:js|cjs|mjs|exe))/gi)]
    .map(m => m[1]).filter(Boolean);
  // 从后往前取第一个真实存在的：shim 的常见写法是先给一个默认值、
  // 再用 IF EXIST 覆盖成真正的入口，所以最后一个存在的才是它真要跑的。
  for (let i = hits.length - 1; i >= 0; i--) {
    // %~dp0 的值**自己就带结尾反斜杠**，所以 shim 里两种写法都会出现：
    //   SET "A=%~dp0\node_modules\npm\bin\npx-cli.js"   ← 多写了一个分隔符
    //   SET "B=%~dp0entry.js"                          ← 直接接文件名
    // 只处理第一种的话，第二种会被解析成 `<dir>\.entry.js`（前面多一个点），
    // 于是"文件不存在"→ 放弃第二条路 → 灯继续灰。实测自测就是这么挂的。
    const rel = path.resolve(dir, hits[i].replace(/^[\\/]+/, '').replace(/\//g, path.sep));
    if (!fs.existsSync(rel)) continue;
    if (/\.(js|cjs|mjs)$/i.test(rel)) {
      // node.exe 一般就在 shim 旁边（npm 自己的目录布局）；没有再问 PATH。
      const near = path.join(dir, 'node.exe');
      const node = fs.existsSync(near) ? near : findOnPath('node');
      if (!node) return null;
      return { file: node, args: [rel], route: `改走 node 直跑 shim 入口（${path.basename(rel)}）` };
    }
    return { file: rel, args: [], route: `改走直跑 ${path.basename(rel)}` };
  }
  return null;
}

// 执行一个命令，返回 { out, route }。
//
// route 为空 = 按原样执行的；非空 = cmd 那条路一个字都没说、已经换了一条路。
// **换路这件事必须往上传**：悄悄换条路还假装结果一样，就是另一种"静默兜底"。
function execCapture(argv, opts) {
  const isWinBatch = process.platform === 'win32' && /\.(cmd|bat)$/i.test(argv[0]);
  if (!isWinBatch) return { out: execFileSync(argv[0], argv.slice(1), opts), route: '' };

  // cmd /s /c 的引号规则：`/s` 会**剥掉最外层一对引号**（cmd /? 里第 2 条规则）。
  // 所以整行必须自己再包一层，否则第一个参数自带的引号会被当成外层引号吃掉：
  //   "C:\Program Files\nodejs\npx.cmd" --yes oxlint@latest ...
  //   → 剥掉后变成 C:\Program Files\nodejs\npx.cmd" --yes ...  ← 引号跑到中间去了
  //
  // 这一段**实测是对的**（npx.cmd --version → 10.9.9，401ms）。
  // 曾经有一次"复现失败"把这里判成 bug，原因是那个复现脚本漏了
  // windowsVerbatimArguments，Node 就自己又加了一层引号 → cmd 看到的是
  // \"C:\...\npx.cmd\" → 报"不是内部或外部命令"。**错的不是这里，是复现脚本。**
  // 所以：改这一行之前，先确认你的复现和这里传的选项一致。
  const inner = argv.map(quoteWin).join(' ');
  const cmdline = `"${inner}"`;
  try {
    const out = execFileSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', cmdline], {
      ...opts, windowsVerbatimArguments: true,
    });
    return { out, route: '' };
  } catch (e) {
    // 有话说就听它的（cmd 会忠实转述子进程的 stderr）。一句话都没说，才换路。
    const silent = !String(e.stdout || '').trim() && !String(e.stderr || '').trim();
    if (!silent) throw e;
    const via = shimTarget(argv[0]);
    if (!via) throw e;
    try {
      const out = execFileSync(via.file, [...via.args, ...argv.slice(1)], opts);
      return { out, route: `${via.route}；cmd 那条路一个字都没说（退出码 ${e.status}）` };
    } catch (e2) {
      // 绕开 cmd 也失败：留它给的错，因为它至少会说人话。
      // 两条路都沉默 → 抛回原来那个，让调用方把 cmd= 那行原样带出去给人复现。
      const said = String(e2.stdout || '').trim() || String(e2.stderr || '').trim();
      throw said ? e2 : e;
    }
  }
}

export function probe(name) {
  const a = ADAPTERS[name];
  if (!a) return { ok: false, reason: `不支持的检查器：${name}` };
  const { argv, via } = buildArgv(a.probe[0], a.probe.slice(1));
  if (!argv) return { ok: false, reason: '这台机器上既没有装它，也没有 npx', via };
  try {
    const r = execCapture(argv, {
      encoding: 'utf8', timeout: 120_000, stdio: ['ignore', 'pipe', 'pipe'],
    });
    return {
      ok: true,
      version: String(r.out).trim().split('\n')[0],
      via: r.route ? `${via}·${r.route}` : via,
    };
  } catch (e) {
    return { ok: false, reason: e.code === 'ENOENT' ? '命令不存在' : `${e.message}`.slice(0, 200), via };
  }
}

// 跑一个外部检查器并归一化。
//
// 返回结构里 ok 的含义是"**这个检查器给出了可信结论**"，不是"没发现问题"。
// 调用方必须分开处理：
//   ok:false  → 这一类检查没做成（工具没装 / 超时 / 输出坏了）→ 覆盖缺口
//   ok:true 且 diagnostics 空 → 真的没问题（这是结论）
export function runExternal(name, dir, opts = {}) {
  // 外部检查器会偶发失败，而且失败得很干净：stdout 空、stderr 空、退出码 5。
  // 实测过：同一目标同一台机器，CLI 里绿、服务进程里灰，再跑一次又绿。
  // 真因没完全查清（最像 npx 首次拉包/缓存锁的竞争），但**这件事本身必须处理**：
  // 一个"刚才绿、现在灰、再跑又绿"的灯，人会直接不信它 —— 而它本来是这里最该被信的一盏。
  //
  // 处理方式是重试一次，而不是把失败当成功：
  //   · 第一次失败 → 重试
  //   · 重试成功 → 照常返回结论，但 via 里标出重试过（不掩盖）
  //   · 两次都失败 → 灰，reason 写"试了两次"，带上两次的错误码
  // 重试只发生在失败路径上，正常情况一次就完，不会变慢。
  const first = runExternalOnce(name, dir, opts);
  if (first.ok) return first;

  // 只在"根本没跑起来"时重试。扫到 0 个文件、输出不是 JSON 这类是确定性失败，
  // 重试只会浪费 3 秒然后拿到同样的答案。
  const retriable = /没有输出|命令不存在|spawn|ETXTBSY|EBUSY/.test(first.reason || '');
  if (!retriable) return first;

  const second = runExternalOnce(name, dir, opts);
  if (second.ok) return { ...second, retried: true, firstError: first.reason };

  // 两次都"一个字都没说" → 这时候唯一还有信息量的问题就是"node 自己能不能起"。
  // 放在这里而不是 runExternalOnce 里，是因为它只该出现一次（那边会出两次），
  // 而且只在真的全沉默时才值得多起一个进程去问。
  const bothSilent = /没有输出/.test(first.reason || '') && /没有输出/.test(second.reason || '');
  return {
    ...second,
    reason: `试了两次都没跑起来。第一次：${first.reason}；第二次：${second.reason}`
      + (bothSilent ? `。${probeNodeAlive()}` : ''),
  };
}

// 退出码要能指向一种病，否则它只是把困惑往后推了一层。
//
// 这里原先把 5 写成"系统拒绝启动这个子进程"，**那句话是错的**，而且错在要害上：
//   · CreateProcess 被拒（受限账户 / AppLocker / 杀软）时，Node 给的是
//     status=null + code=EACCES（实测 EINVAL 也是这个形态：status=null、code=EINVAL）。
//     也就是说 status 有值 = **子进程真的起来了并自己返回了这个码**。
//   · 把"起来了但失败"说成"系统不让起"，会让人去改账户权限、换目录、重装依赖 ——
//     全是白改，因为进程本来就起得来。
//
// 所以退出码只描述"它返回了几"，原因一项交给 stdout/stderr 和 probeNodeAlive 去说。
//   9009 —— cmd.exe 找不到这条命令（npx.cmd 不在 PATH，或引号被 /s 剥掉后按空格切了）
//   1 + 有 stderr —— 那是检查器自己报的，stderr 原样带出去就行
function hintFor(status, stderr) {
  if (stderr && String(stderr).trim()) return '';
  if (status === 5) {
    return '（退出码 5 是**子进程自己返回的**，不是"系统拒绝启动"——那种情况 Node 给的是 status=null + code=EACCES。'
      + 'stdout 和 stderr 同时为空，说明它连话都没来得及说；把上面 cmd= 那行原样贴到终端跑一遍，能看到真正的报错）';
  }
  if (status === 9009) return '（9009 = cmd 找不到这条命令；检查 npx 是否在 PATH）';
  return '';
}

// 两条路都沉默的时候，至少把"这个环境里 node 本身能不能起"测出来。
//
// 为什么单问这一个问题：它把"整个运行环境受限"和"只有 cmd 这条路不通"分开 ——
// 这两种处置完全相反（前者别折腾了，后者绕开 cmd 就行），而它们的现象一模一样。
function probeNodeAlive() {
  const near = [];
  try {
    if (process.execPath && /node(\.exe)?$/i.test(process.execPath)) near.push(process.execPath);
  } catch { /* 读不到 process.execPath 不影响后面 */ }
  const onPath = findOnPath('node');
  if (onPath) near.push(onPath);
  if (!near.length) return 'node：PATH 里没有 node，进程自己的 execPath 也不是 node';
  const node = near[0];
  try {
    const out = execFileSync(node, ['--version'], {
      encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'],
    });
    return `node：能起（${node} → ${String(out).trim()}），所以问题在 cmd/npx 那一层，不在这个项目`;
  } catch (e) {
    return `node：**也起不来**（${node} → ${e.code || `退出码 ${e.status}`}）—— 整个运行环境在限制子进程，换命令/改参数都没用`;
  }
}

// 自己试着往某个目录写一个字节，并和一个"已知可写"的对照点比较。
//
// ── 为什么要这一步（这是本文件里最值钱的一段） ──────────────────────
//
// "npm 报 EPERM"至少有四种完全不同的原因，处置相反：
//   A. .npmrc 里 cache 写成了 bash 路径 → 改配置，5 秒的事
//   B. 另一个 npm 进程占着这个目录     → 等它跑完
//   C. 杀软/EDR 拦了写操作             → 加白名单
//   D. **这个进程整体没有写权限**（只读沙箱、受限容器）→ 换地方跑，改什么都没用
//   E. **就是那个目录不可写**（比如指到了 C:\Windows\System32）→ 换个 cache 位置
//
// 光看 stderr 分不出这些，而 D 和 E 最容易被误判成 A —— 实测都发生过：
// 打包后的 exe 在只读沙箱里跑，报的 EPERM 里带 `_cacache\tmp\xxx`，
// 归因写成"去改 .npmrc"，而 .npmrc 早就是对的，改了也白改。
//
// ── 判据为什么必须试两个地方 ────────────────────────────────────────
//
// 只试目标目录的话，遇到"目标目录不可写但别处能写"（情况 E）会得出
// "整个进程只读"（情况 D）—— 又是一个指向错误方向的结论。
// 所以要一个对照点：`os.tmpdir()` 是标准可写目录，它都写不了才叫"进程被托管成只读"。
function writeProbe(dir) {
  const one = (d) => {
    if (!d) return null;
    try {
      if (!fs.existsSync(d)) return { ok: null, why: '不存在' };
      const p = path.join(d, `.dsh-write-probe-${process.pid}`);
      fs.writeFileSync(p, 'x');
      fs.rmSync(p);
      return { ok: true };
    } catch (e) {
      return { ok: false, code: e.code || String(e.message || '').slice(0, 40) };
    }
  };
  const target = one(dir);
  if (!dir) return target;
  // 对照点：只有目标失败时才值得多写一次
  const control = (target && target.ok === false) ? one(os.tmpdir()) : null;
  return { ...target, control, dir };
}

// 判"这个检查器不认识 --ignore-pattern 参数"。
//
// 为什么不能只看"stderr 里有没有出现 --ignore-pattern"（原来的写法，实测翻过车）：
// npx 起不来时会把**整条命令行回显**在 stderr 里，而我们的命令行里就带着
// `--ignore-pattern=**/node_modules/**`。于是任何一次 npx 失败（npm 缓存 EBUSY、
// EPERM、断网）都被误判成"老版本不认识这个参数" → 退回重跑时把忽略清单**整个丢掉**
// → 那一次恰好跑成了，就扫进 node_modules，把别人包的语法错算成"你这盏灯红 2 条 error"
// （2026-12-25 自测实跑抓到：`外部检查器：node_modules 里的语法错不算进你这盏灯 — red 2 条 error`）。
// 丢掉过滤还给出一个指向错误方向的确定结论，比"这盏灯没跑成"坏得多。
//
// 现在要求"不认识 / 非法 / 不支持"这类词和这个参数出现在**同一行**：
//   clap 老版本：error: unexpected argument '--ignore-pattern' found   → 算
//   oxlint 报错：invalid option '--ignore-pattern'                      → 算
//   npm EBUSY：  npm error ... cmd=... --ignore-pattern=**/...         → 不算（这行没有"不认识"）
// 导出给自测：真实老版本 oxlint 在这台机器上装不出来，只能把两种 stderr 喂进来断言。
export function ignoreFlagUnsupported(text) {
  return String(text || '').split('\n').some(l =>
    /unexpected argument|unknown argument|unrecognized|invalid option|not supported|不支持|wasn't expected|was not expected/i.test(l)
    && /--ignore-pattern/i.test(l));
}

// 有些失败在 stderr 里写得很清楚，但"退出码 1 + npm error…"这种原文对着改不动。
// 这里只翻**实测撞过**的几种，每一种都必须落到一个具体动作上；
// 认不出来就一个字都不说，不许硬猜（硬猜就是这次要修的病）。
// 导出给自测用：这个函数是"假诊断"唯一还可能长出来的地方，
// 而它的三条分支（进程只读 / 目录不可写 / npm 自己配置）在真实机器上
// 没法同时复现。所以留一个注入口，让自测能把三种证据都喂进去。
// probeFn 默认就是真的 writeProbe，生产路径不会用到这个参数。
export function stderrHint(stderr, probeFn = writeProbe) {
  const s = String(stderr || '');
  if (!s.trim()) return '';

  // npm 往某个目录写不进去（EPERM / EACCES）。
  //
  // 判据只能绑在"npm 报权限错"这件事上，**不能要求 stderr 里出现 `_cacache`**：
  // 实测换一个不可写的 cache 目录，npm 报的是
  //     npm error syscall mkdir / npm error path C:\Windows\System32\nope
  // 一个 `_cacache` 都没有 —— 第一版就是这么漏判的。
  //
  // 而这盏灯灰了两天的真正现场（2026-12-11）是：
  //     ~/.npmrc 里写着 cache=/c/Users/<user>/WorkBuddy/<某次会话>/.npm-cache
  // 那是 Git Bash 的路径写法，Windows 原生 npm 解析成 C:\c\Users\...
  // —— 前面凭空多一层 c。往那个位置写 `_cacache\tmp\xxx` 时 EPERM。
  // 为什么看起来"时好时坏"：这次不需要写缓存（包已经在）就正常；
  // 一旦 `@latest` 要去 registry 核版本、要写 tmp，就 EPERM。
  if (/npm error code (EPERM|EACCES)/i.test(s) || /EPERM: operation not permitted/i.test(s)) {
    const at = (s.match(/npm error path ([^\r\n]+)/i) || [])[1] || '';
    // 从报错路径推出"它想写哪个目录"：给的是已存在的文件就取上一级，是目录就用它自己。
    // 路径**不存在**时（最常见：npm 想新建一个目录）保留原路径做文案 ——
    // 那才是 npm 真正想写的位置；试写则退到上一级，因为不存在的目录没法试。
    const wantPath = at.trim();
    let dir = '';
    let probeDir = '';
    if (wantPath) {
      let isDir = false;
      try { isDir = fs.existsSync(wantPath) && fs.statSync(wantPath).isDirectory(); } catch { /* 读不到就当不是目录 */ }
      dir = isDir ? wantPath : (fs.existsSync(wantPath) ? path.dirname(wantPath) : wantPath);
      probeDir = fs.existsSync(dir) ? dir : path.dirname(dir);
    }
    const probe = probeFn(probeDir);
    const malformed = /[\\/]c[\\/]Users[\\/]|^\/[a-z]\//i.test(at);      // C:\c\Users\... 或 /c/Users/...
    const bashStyleCache = /cache\s*=\s*\//i.test(s);

    // ① 目标写不了，而且**对照点也写不了** → 这个进程被托管成只读。
    //    这是最该先说的一条，因为其它几条的处置在这里全都无效，照着做只会白忙。
    if (probe && probe.ok === false && probe.control && probe.control.ok === false) {
      return `（**这个进程本身写不了文件**：我往 ${dir || '同一个目录'} 试写一个字节拿到 ${probe.code}，`
        + `换成系统临时目录试也是 ${probe.control.code}。所以这既不是 npm 的问题、也不是 .npmrc 的问题、`
        + `更不是被检查那个项目的问题 —— 是**运行它的环境把写入关掉了**（只读沙箱 / 受限容器 / 安全软件接管）。`
        + `换一个能写的环境跑，或者给它写权限；改代码、改 prompt、重装依赖都不会好）`;
    }

    // ② 目标目录不可写，但别处能写 → 就是那个目录的事，换个位置即可。
    if (probe && probe.ok === false && probe.control && probe.control.ok === true) {
      return `（**npm 要写的那个目录不可写**：${dir || at.trim()}（我试写拿到 ${probe.code}，`
        + `但在系统临时目录里写是成功的，所以不是整个环境不让写）。`
        + `换个能写的位置即可：\`npm config set cache "<一个可写目录>"\`；`
        + '如果那个路径长成 C:\\c\\Users\\... 这种前面多一层 c 的样子，'
        + '说明 .npmrc 里的 cache 是 bash 写法（/c/Users/...），把那一行删掉用默认值就好。'
        + `这跟被检查那个项目里的代码一个字都没关系）`;
    }

    // ③ 我能写，只有 npm 写不进去 → 这时才轮到 npm 自己的配置/状态。
    const parts = [];
    if (malformed || bashStyleCache) {
      parts.push('stderr 里那个路径本身就是畸形的'
        + (at ? `（${at.trim()}）` : '')
        + '，最像 .npmrc 里把 cache 写成了 bash 路径（/c/Users/...），Windows 原生 npm 会解析成 C:\\c\\Users\\...'
        + '—— 前面凭空多一层 c。改法：`npm config set cache "<一个可写目录>"`，或把 .npmrc 里那行 cache 删掉用默认值');
    } else {
      parts.push(`npm 往 ${dir || '那个目录'} 写不进去，而我往同一处试写是成功的`
        + '（所以权限本身没问题）');
      parts.push('剩下三种可能，按这个顺序查：'
        + '① 另一个 npm/安装进程正占着这个目录，等它跑完再试；'
        + '② 安全软件拦了 npm 的写操作，看它的拦截日志；'
        + '③ npm 自己的缓存坏了，`npm cache verify`（或直接删掉 _cacache 让它重建）');
    }
    return `（${parts.join('；')}。这一条跟被检查那个项目里的代码一个字都没关系）`;
  }
  if (/npm error code E404|404 Not Found - GET/i.test(s)) {
    return '（npm 拿不到这个包：离线/内网/镜像没同步。先看 npm config get registry，'
      + '或者本机装一个检查器免得每次走 npx）';
  }
  return '';
}

function runExternalOnce(name, dir, opts = {}) {
  const a = ADAPTERS[name];
  if (!a) return { ok: false, checker: name, reason: `不支持的检查器：${name}` };

  if (!fs.existsSync(dir)) {
    return { ok: false, checker: name, reason: `路径不存在：${dir}` };
  }

  const { argv, via } = buildArgv(a.probe[0], a.build(dir, opts).slice(1));
  if (!argv) {
    return { ok: false, checker: name, reason: '这台机器上既没有装它，也没有 npx', via };
  }

  const run = (theArgv) => {
    let raw = '';
    let stderr = '';
    let route = '';
    try {
      const r = execCapture(theArgv, {
        encoding: 'utf8',
        timeout: opts.timeoutMs || 180_000,
        maxBuffer: 64 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      raw = r.out;
      route = r.route || '';
    } catch (e) {
      raw = ((e.stdout || '') + '').toString();
      stderr = (e.stderr || '').toString();
      if (!raw.trim()) return { fatal: e, raw, stderr, route };
    }
    return { fatal: null, raw, stderr, route };
  };

  let { fatal, raw, stderr, route } = run(argv);

  // 忽略参数不被认识 → 退回去重跑一次。
  //
  // 为什么要这一层：`--ignore-pattern` 是 oxlint 近年才有的参数。老版本收到它会
  // 直接报 "unexpected argument" 退出，于是"传了忽略清单"这件事反而让整盏灯变灰。
  // 那种失败长得很像"检查器坏了"，而真相是我们用了一个它没有的参数。
  // 退回时的结论必须标出来（ignored:false），不能悄悄少掉过滤还让人以为过滤过了。
  let ignoreDropped = false;
  if (fatal && opts.ignoreGlobs && opts.ignoreGlobs.length
      && ignoreFlagUnsupported(`${stderr}\n${fatal.message || ''}`)) {
    const bare = buildArgv(a.probe[0], a.build(dir, { ...opts, ignoreGlobs: [] }).slice(1));
    if (bare.argv) {
      ({ fatal, raw, stderr, route } = run(bare.argv));
      ignoreDropped = true;
    }
  }

  // 换过路就把这件事写进 via：悄悄换路等同于静默兜底，报告层有权知道。
  const viaOut = route ? `${via}·${route}` : via;

  if (fatal && !raw.trim()) {
    // 失败原因必须能定位。只写"退出码 5"是不够的。
    // 所以把 spawn 层的错误码、信号、工作目录、实际命令行一起带上。
    //
    // 标题必须跟事实一致：stdout 空但 stderr 全是 npm 报错的时候，
    // 写"没有输出"就是自相矛盾 —— 实测真就出现过"没有输出（…）：npm error code EPERM"，
    // 一句话里前半截说没输出、后半截贴了一屏输出。
    const silent = !String(stderr || '').trim();
    const headline = silent
      ? '完全没有输出（stdout 和 stderr 都是空的）'
      : '没拿到结果（stdout 是空的，stderr 有话说）';
    const why = [
      fatal.code && `code=${fatal.code}`,
      fatal.errno !== undefined && `errno=${fatal.errno}`,
      fatal.signal && `signal=${fatal.signal}`,
      `cwd=${process.cwd()}`,
      // 把实际执行的命令行一起带上。只报"退出码 5"，人完全无从下手；
      // 带上命令行，至少能复制到终端里自己复现一次。
      `cmd=${argv.map(x => (/\s/.test(x) ? `"${x}"` : x)).join(' ').slice(0, 300)}`,
    ].filter(Boolean).join(' ');
    const cut = stderr.length > 400 ? '…' : '';
    return {
      ok: false, checker: name, via: viaOut,
      reason: `${headline}（退出码 ${fatal.status}；${why}）${stderr ? '：' + stderr.slice(0, 400) + cut : ''}`
        + `${hintFor(fatal.status, stderr)}${stderrHint(stderr)}`,
    };
  }

  let json;
  try {
    json = JSON.parse(raw);
  } catch {
    // oxlint 在"没有可 lint 的文件"时，会**先打一行人话再打 JSON**：
    //   No files found to lint. Please check your paths and ignore patterns.
    //   { "diagnostics": [], "number_of_files": 0, ... }
    // 整段不是合法 JSON，于是这里报"输出不是 JSON，前 160 字：<机器输出>"。
    // 那句话对人是没用的：它把"这一类文件它不认"说成了"工具输出坏了"，
    // 而两者要做的处置完全相反（前者是换个查法，后者是查工具）。
    // 所以：把两种病分开说，并且尽量把后面那段 JSON 捡回来用。
    const noFiles = /No files found to lint/i.test(raw);
    const brace = raw.indexOf('{');
    let salvaged = null;
    if (brace !== -1) {
      try { salvaged = JSON.parse(raw.slice(brace)); } catch { salvaged = null; }
    }
    if (salvaged) {
      json = salvaged;                       // 能捡回来就按正常结果继续走
      if (noFiles) json.__noFilesWarning = true;
    } else if (noFiles) {
      return {
        ok: false, checker: name, via: viaOut,
        reason: '没有可检查的文件（检查器不认识这个目录里的文件类型）'
          + `：${dir}。这不是"没问题"，是"它没看"`,
      };
    } else {
      return {
        ok: false, checker: name, via: viaOut,
        reason: `输出不是 JSON，前 160 字：${raw.slice(0, 160)}`,
      };
    }
  }

  const adapted = a.adapt(json, dir);
  if (!adapted.ok) return { ok: false, checker: name, via: viaOut, reason: adapted.reason };

  // 扫到 0 个文件 → 不是"干净"，是"没扫到东西"。
  // 这两个必须分开：一个是可以上线的结论，一个是要去查路径配置的错误。
  if (!adapted.scannedFiles) {
    // 但原因有两种，处置完全不同：
    //   · 路径/配置错了        → 去改路径
    //   · 这个目录里没有它认的文件（比如只有 .html） → 换个查法，路径是对的
    // 第一版把两者说成同一句"路径或配置有问题"，等于让人去查一个没问题的东西。
    const noLintable = json.__noFilesWarning === true;
    return {
      ok: false, checker: name, via: viaOut,
      code: noLintable ? 'NO_LINTABLE_FILES' : 'ZERO_FILES',
      reason: noLintable
        ? `这个目录里没有它认识的源文件（它只看 .js/.ts 这类，HTML 里的脚本不算）：${dir}`
        : `扫到 0 个文件（路径或配置有问题）：${dir}`,
    };
  }

  // 相对路径统一成绝对路径，否则跨目录对比时同一文件会被当成两个
  const diagnostics = adapted.diagnostics.map(d => ({
    ...d,
    file: d.file && !path.isAbsolute(d.file) ? path.resolve(d.file) : d.file,
  }));

  return {
    ok: true,
    checker: name,
    via: viaOut,
    version: null,
    scannedFiles: adapted.scannedFiles,
    rulesLoaded: adapted.rulesLoaded,
    diagnostics,
    summary: countBy(diagnostics),
    // 忽略清单有没有真的生效。false = 这个版本的检查器不认那个参数，
    // 于是结论里混着依赖目录的诊断 —— 报告层必须为此降级，不能当干净的结论用。
    ...(ignoreDropped ? { ignored: false } : {}),
  };
}

function countBy(list) {
  const out = { total: list.length, bySeverity: {}, byRule: {} };
  for (const d of list) {
    out.bySeverity[d.severity] = (out.bySeverity[d.severity] || 0) + 1;
    out.byRule[d.rule] = (out.byRule[d.rule] || 0) + 1;
  }
  return out;
}
