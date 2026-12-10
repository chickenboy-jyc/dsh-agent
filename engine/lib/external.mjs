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
// 同理，工具没装 / 超时 / 输出不是 JSON，都必须成为**明确的没查成**，
// 而不是"0 条"。0 条是结论，没查成不是结论，两者混起来就等于骗人。

import fs from 'node:fs';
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
    build: (dir) => ['oxlint', '--format', 'json', dir],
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

function execCapture(argv, opts) {
  const isWinBatch = process.platform === 'win32' && /\.(cmd|bat)$/i.test(argv[0]);
  if (isWinBatch) {
    // cmd /s /c 的引号规则：`/s` 会**剥掉最外层一对引号**。
    // 所以整行必须自己再包一层，否则第一个参数自带的引号会被当成外层引号吃掉：
    //   "C:\Program Files\nodejs\npx.cmd" --yes oxlint@latest ...
    //   → 剥掉后变成 C:\Program Files\nodejs\npx.cmd" --yes ...  ← 引号跑到中间去了
    // 结果是 cmd 把路径按空格切开，报"不是内部或外部命令"，或者干脆退出码 5。
    //
    // 这个坑只在**服务进程**里稳定复现，CLI 里一直是好的 —— 因为 CLI 的 PATH
    // 里能直接找到 oxlint，根本不走 npx.cmd 这一支。所以"本机能跑"骗了我很久。
    // 加了断言（selftest 里"外部检查器：带空格的路径也能跑"）才按住。
    const inner = argv.map(quoteWin).join(' ');
    const cmdline = `"${inner}"`;
    return execFileSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', cmdline], {
      ...opts, windowsVerbatimArguments: true,
    });
  }
  return execFileSync(argv[0], argv.slice(1), opts);
}

export function probe(name) {
  const a = ADAPTERS[name];
  if (!a) return { ok: false, reason: `不支持的检查器：${name}` };
  const { argv, via } = buildArgv(a.probe[0], a.probe.slice(1));
  if (!argv) return { ok: false, reason: '这台机器上既没有装它，也没有 npx', via };
  try {
    const out = execCapture(argv, {
      encoding: 'utf8', timeout: 120_000, stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, version: String(out).trim().split('\n')[0], via };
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
  return {
    ...second,
    reason: `试了两次都没跑起来。第一次：${first.reason}；第二次：${second.reason}`,
  };
}

// 退出码要能指向一种病，否则它只是把困惑往后推了一层。
//
// 这三种是实测撞过的：
//   5    —— 系统拒绝了子进程（受限账户 / 受限运行环境）。**不是项目的错**，
//           换命令、重装依赖、改配置都不会好。
//   9009 —— cmd.exe 找不到这条命令（npx.cmd 不在 PATH，或者引号被 /s 剥掉后按空格切了）
//   1 + 有 stderr —— 那是检查器自己报的，stderr 原样带出去就行
function hintFor(status, stderr) {
  if (stderr && String(stderr).trim()) return '';
  if (status === 5) return '（退出码 5 = 系统拒绝启动这个子进程，常见于受限运行环境或受限账户；不是这个项目的问题）';
  if (status === 9009) return '（9009 = cmd 找不到这条命令；检查 npx 是否在 PATH）';
  return '';
}

function runExternalOnce(name, dir, opts = {}) {  const a = ADAPTERS[name];
  if (!a) return { ok: false, checker: name, reason: `不支持的检查器：${name}` };

  if (!fs.existsSync(dir)) {
    return { ok: false, checker: name, reason: `路径不存在：${dir}` };
  }

  const { argv, via } = buildArgv(a.probe[0], a.build(dir).slice(1));
  if (!argv) {
    return { ok: false, checker: name, reason: '这台机器上既没有装它，也没有 npx', via };
  }

  let raw = '';
  let stderr = '';
  try {
    raw = execCapture(argv, {
      encoding: 'utf8',
      timeout: opts.timeoutMs || 180_000,
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (e) {
    // 注意：这里 **不能** 因为退出码非 0 就判失败。
    // oxlint 发现 error 级问题时也会返回非 0，而它仍然给了完整 JSON。
    // 所以先看有没有可用输出，输出可用就照常解析，退出码只作为附注。
    raw = (e.stdout || '').toString();
    stderr = (e.stderr || '').toString();
    if (!raw.trim()) {
      // 失败原因必须能定位。只写"退出码 5"是不够的 ——
      // 实测在服务进程里就是"退出码 5 + stdout 空 + stderr 空"，
      // 光看这句话完全不知道该查什么（后来查出来是 cmd.exe 在无控制台进程里的问题）。
      // 所以把 spawn 层的错误码、信号、以及当时的工作目录一起带上。
      const why = [
        e.code && `code=${e.code}`,
        e.errno !== undefined && `errno=${e.errno}`,
        e.signal && `signal=${e.signal}`,
        `cwd=${process.cwd()}`,
        // 把实际执行的命令行一起带上。只报"退出码 5"，人完全无从下手；
        // 带上命令行，至少能复制到终端里自己复现一次。
        `cmd=${argv.map(x => (/\s/.test(x) ? `"${x}"` : x)).join(' ').slice(0, 300)}`,
      ].filter(Boolean).join(' ');
      return {
        ok: false, checker: name, via,
        reason: `没有输出（退出码 ${e.status}；${why}）${stderr ? '：' + stderr.slice(0, 200) : ''}${hintFor(e.status, stderr)}`,
      };
    }
  }

  let json;
  try {
    json = JSON.parse(raw);
  } catch {
    return {
      ok: false, checker: name, via,
      reason: `输出不是 JSON，前 160 字：${raw.slice(0, 160)}`,
    };
  }

  const adapted = a.adapt(json, dir);
  if (!adapted.ok) return { ok: false, checker: name, via, reason: adapted.reason };

  // 扫到 0 个文件 → 不是"干净"，是"没扫到东西"。
  // 这两个必须分开：一个是可以上线的结论，一个是要去查路径配置的错误。
  if (!adapted.scannedFiles) {
    return { ok: false, checker: name, via, reason: `扫到 0 个文件（路径或配置有问题）：${dir}` };
  }

  // 相对路径统一成绝对路径，否则跨目录对比时同一文件会被当成两个
  const diagnostics = adapted.diagnostics.map(d => ({
    ...d,
    file: d.file && !path.isAbsolute(d.file) ? path.resolve(d.file) : d.file,
  }));

  return {
    ok: true,
    checker: name,
    via,
    version: null,
    scannedFiles: adapted.scannedFiles,
    rulesLoaded: adapted.rulesLoaded,
    diagnostics,
    summary: countBy(diagnostics),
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
