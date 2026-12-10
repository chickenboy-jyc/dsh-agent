// HTTP 服务：把 agent 包成浏览器能用的东西。
//
// 零依赖，只用 node 内置 http。
// 流式：用 SSE 把每一步推给前端 —— 因为"看整条链路"必须是实时的，
// 等 40 秒才出结果，等于又回到"改完试一下看最终答案"。

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { run } from '../lib/orchestrator.mjs';
import { TOOLS, CATALOG } from '../tools/index.mjs';
import { renderReplay, analyze, readTrace } from '../lib/replay.mjs';
import { resolveDsh, readApiKey } from '../lib/dsh-driver.mjs';
import { runCheckup } from '../lib/checkup.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const RUNS = path.join(ROOT, 'runs');
const WEB = path.join(ROOT, 'web');
const LOGDIR = path.join(ROOT, 'logs');
const LOGFILE = path.join(LOGDIR, 'server.log');
const PORT = Number(process.env.PORT || 7788);

// 自己给自己认身份的标记。端口被占时靠它区分
// "我自己的另一个实例" 和 "别的程序占了这个端口" —— 这两种情况处置完全相反。
const MARKER = 'x-dsh-agent';
const MARKER_VALUE = '1';

// ---------- 落盘日志 ----------
// 为什么必须有：这个服务被强杀过一次，stderr 一片空白，
// 事后完全无从判断"是被杀、是崩了、还是自己退出的"。
// 一个专门抓"静默失败"的工具，自己不能静默失败。
function logLine(level, msg, extra) {
  const line = `${new Date().toISOString()} [${level}] ${msg}${extra ? ' ' + JSON.stringify(extra) : ''}\n`;
  try {
    fs.mkdirSync(LOGDIR, { recursive: true });
    fs.appendFileSync(LOGFILE, line);
  } catch { /* 写不进日志也不能因此挂掉，控制台还在 */ }
  const tag = { info: '  ', warn: '  !', error: '  ✗' }[level] || '  ';
  console.log(tag + ' ' + msg);
}

// 上一次是正常退出的吗？
//
// 为什么需要这个：`taskkill /F` 等同于 SIGKILL，进程连写日志的机会都没有，
// 日志里那次会话就只有"启动"，没有"退出"，中间什么都没有。
// 光靠服务自己记录，永远盖不住这种情况 —— 但**下一次启动**可以把它说出来。
//
// 判据：最后一条"服务已启动"之后，有没有一条"服务退出"或"服务已停止"。
//
// **但这不能当成"崩溃告警"来用。** 实测发现 Windows 上根本没法优雅终止 node
// （`taskkill /PID` 不带 /F 直接报"只能强行终止"），而直接关控制台窗口
// 也不保证触发 SIGINT。也就是说在这个平台上，"没有退出记录"覆盖了
// 正常关窗口、被杀、崩溃三种情况 —— 它分不开。
//
// 所以这里不喊"可能崩了"，只如实说"没留下退出记录"，然后给出当时有没有异常。
// 只有当日志里真有 [error] 时，才值得说"看起来是崩的"。
// 一个总在正常路径上报警的警告，会训练人忽略它 —— 那比不报更糟。
function inspectLastSession() {
  let text;
  try { text = fs.readFileSync(LOGFILE, 'utf8'); } catch { return null; }
  const lines = text.split('\n').filter(Boolean);

  let startIdx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/\[info\] 服务已启动/.test(lines[i])) { startIdx = i; break; }
  }
  if (startIdx < 0) return null;

  const after = lines.slice(startIdx + 1);
  const cleanExit = after.some(l => /服务(退出|已停止)/.test(l));
  if (cleanExit) return null;

  const errors = after.filter(l => /\[error\]/.test(l));
  return {
    startedAt: lines[startIdx].slice(0, 19),
    // 有 error 才叫"看起来崩了"，没有就只是"没留退出记录"
    lookedLikeCrash: errors.length > 0,
    errors: errors.slice(-2),
    tail: after.slice(-3),
  };
}

// 运行中的任务只在 SSE 那条路上用，而 SSE 是边跑边推、不查状态，
// 所以这里不再维护 LIVE 表 —— 之前 set 了从来没人 get，是死代码。

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    [MARKER]: MARKER_VALUE,
  });
  res.end(body);
}

function serveStatic(req, res, urlPath) {
  const rel = urlPath === '/' ? 'index.html' : urlPath.slice(1);
  const file = path.join(WEB, rel);
  // 防目录穿越
  if (!file.startsWith(WEB)) return json(res, 403, { error: 'forbidden' });
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    return json(res, 404, { error: 'not found' });
  }
  const ext = path.extname(file);
  const mime = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.json': 'application/json; charset=utf-8',
  }[ext] || 'application/octet-stream';
  res.writeHead(200, { 'content-type': mime, 'cache-control': 'no-store', [MARKER]: MARKER_VALUE });
  // HEAD 要的是头，不是内容。不特判的话监控脚本、curl -I 会拿到 405，
  // 看起来像服务坏了，其实只是没实现 HEAD。
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(file).pipe(res);
}

async function handleRun(req, res) {
  let body = '';
  for await (const chunk of req) body += chunk;
  let p;
  try { p = JSON.parse(body || '{}'); } catch { return json(res, 400, { error: 'body 不是合法 JSON' }); }

  const target = p.target;
  if (!target) return json(res, 400, { error: '缺少 target' });

  // 入参强校验用在这里也一样：路径必须存在
  const abs = path.resolve(target);
  if (!fs.existsSync(abs)) return json(res, 400, { error: `路径不存在：${abs}` });

  const mode = p.mode === 'mock' ? 'mock' : 'real';
  const goal = (p.goal || '').trim() || `对 ${path.basename(abs)} 做上线前工程化体检：找出会静默失败、会吞异常、规模失控、缓存可能变旧的地方。`;

  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const runId = `${stamp}_${mode}`;
  const runDir = path.join(RUNS, runId);
  fs.mkdirSync(runDir, { recursive: true });

  const mockScript = mode === 'mock'
    ? JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', p.script || 'mock-script.json'), 'utf8'))
    : null;

  const result = await run({
    goal, target: abs, tools: TOOLS, catalog: CATALOG, runDir, mode, mockScript,
  }).catch(e => ({ status: 'crashed', report: null, error: e.message }));

  // 归因必须跟着一起回。
  // 之前只有 SSE 那条路带 causes，这个接口不带 —— 于是同一个 run，
  // 页面上看得到"参数错/规划跑偏"，用接口拿的人却只看到空数组，
  // 会以为"这次没有任何失败"。字段缺失比值为空更难发现：
  // 前端根本不读这个字段，所以永远测不出来。
  let causes = [];
  try { causes = analyze(readTrace(runDir)); } catch (e) {
    // 记 stack，不只记 message。
    // 这是它扫自己时指出来的：同一处反复降级、只留一句话，定位不了根因。
    // 一个专抓"失败不留痕"的工具，自己的失败也不许只留半条痕。
    logLine('warn', `归因失败 ${runId}：${e.message}`, {
      stack: String(e.stack || '').split('\n').slice(0, 3),
    });
  }

  return json(res, 200, {
    runId, status: result.status, report: result.report,
    usage: result.usage, error: result.error || null, causes,
  });
}

// 跑一次并以 SSE 推流 —— 前端要实时看到每一步
async function handleRunStream(req, res) {
  let body = '';
  for await (const chunk of req) body += chunk;
  let p;
  try { p = JSON.parse(body || '{}'); } catch { return json(res, 400, { error: 'body 不是合法 JSON' }); }

  const target = p.target;
  if (!target) return json(res, 400, { error: '缺少 target' });
  const abs = path.resolve(target);
  if (!fs.existsSync(abs)) return json(res, 400, { error: `路径不存在：${abs}` });

  const mode = p.mode === 'mock' ? 'mock' : 'real';
  const goal = (p.goal || '').trim() || `对 ${path.basename(abs)} 做上线前工程化体检：找出会静默失败、会吞异常、规模失控、缓存可能变旧的地方。`;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const runId = `${stamp}_${mode}`;
  const runDir = path.join(RUNS, runId);
  fs.mkdirSync(runDir, { recursive: true });

  const mockScript = mode === 'mock'
    ? JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', p.script || 'mock-script.json'), 'utf8'))
    : null;

  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
    [MARKER]: MARKER_VALUE,
  });
  const send = (event, data) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  logLine('info', `开始运行 ${runId}`, { target: abs, mode });
  send('start', { runId, target: abs, mode, goal });

  let result;
  try {
    result = await run({
      goal, target: abs, tools: TOOLS, catalog: CATALOG, runDir, mode, mockScript,
      onStep: (ev) => send('step', ev),
    });
  } catch (e) {
    logLine('error', `运行 ${runId} 崩溃：${e.message}`);
    send('fatal', { error: e.message });
    res.end();
    return;
  }

  // 归因（这是前端"一眼分"的数据源）
  const causes = analyze(readTrace(runDir));
  send('done', {
    runId, status: result.status, report: result.report,
    usage: result.usage, causes,
  });
  res.end();
}

function handleReplay(req, res, url) {
  const runId = url.searchParams.get('run');
  const dir = runId ? path.join(RUNS, runId) : null;
  if (!dir || !dir.startsWith(RUNS) || !fs.existsSync(path.join(dir, 'trace.ndjson'))) {
    return json(res, 404, { error: '找不到这次运行' });
  }
  const text = renderReplay(dir);
  const causes = analyze(readTrace(dir));
  return json(res, 200, { text, causes });
}

// ─────────────────────────── 灯板 ───────────────────────────
//
// 这是页面上最快能出结果的那一层：3 秒、不要 key、12 个判据。
// 五阶段要几分钟还要 key，所以灯必须是首屏，不然第一次打开的人
// 不知道这个工具到底在干什么。
//
// 为什么不走 SSE：它本身就是一次 3 秒的同步计算，搞成流式只会
// 增加出错的地方（帧拼装、断线重连），收益是省 3 秒等待 —— 不值。
async function handleCheckup(req, res) {
  let body = '';
  for await (const chunk of req) body += chunk;
  let p;
  try { p = JSON.parse(body || '{}'); } catch { return json(res, 400, { error: 'body 不是合法 JSON' }); }

  const target = p.target;
  if (!target) return json(res, 400, { error: '缺少 target' });

  const abs = path.resolve(target);
  // 路径必须存在，而且必须是目录（灯板是扫一个工程，不是扫一个文件）。
  // 这里如果放任，runCheckup 会在不存在的路径上扫出 0 个文件 → 12 盏灯全绿 ——
  // "什么都没扫"显示成"全通过"，是这套东西最不能犯的错。
  let st;
  try { st = fs.statSync(abs); } catch { return json(res, 400, { error: `路径不存在：${abs}` }); }
  if (!st.isDirectory()) return json(res, 400, { error: `不是一个目录：${abs}（灯板扫的是工程目录）` });

  const payload = await runCheckup(abs);
  logLine('info', `灯板 ${abs}`, { green: payload.tally.green, red: payload.tally.red, gray: payload.tally.gray });
  return json(res, 200, payload);
}

// ─────────────────────────── 目录浏览 ───────────────────────────
//
// 手填绝对路径是最反人类的一步。用页面的人几乎一定会填错一次，
// 然后拿到"路径不存在"，然后开始怀疑这个工具坏了。
//
// 在 Electron 里前端会优先用系统原生选择框（不经过这里）；
// 这个接口是浏览器模式的兜底。
//
// 安全边界（虽然只监听 127.0.0.1，但还是按能被人 hand-craft 请求来设计）：
//   · 只列目录名，不读文件内容
//   · 不跟随符号链接（避免 /api/fs?path= 变成任意读的入口）
//   · 单项上限 500 —— 超出的要么是真大目录，要么是有人在试
function handleFs(req, res, url) {
  const raw = url.searchParams.get('path');
  if (!raw) {
    // 不带路径 = 问"有哪些盘/起点"，给前端一个可点的开始位置
    if (process.platform === 'win32') {
      const drives = [];
      for (let i = 67; i <= 90; i++) {  // C..Z
        const d = `${String.fromCharCode(i)}:\\`;
        try { if (fs.statSync(d).isDirectory()) drives.push(d); } catch { /* 没这个盘 */ }
      }
      return json(res, 200, { path: null, parent: null, entries: drives.map(d => ({ name: d, path: d, dir: true })) });
    }
    return json(res, 200, { path: '/', parent: null, entries: [] });
  }

  const abs = path.resolve(raw);
  let st;
  try { st = fs.statSync(abs); } catch { return json(res, 400, { error: `目录不存在：${abs}` }); }
  if (!st.isDirectory()) return json(res, 400, { error: `不是一个目录：${abs}` });

  let names;
  try { names = fs.readdirSync(abs, { withFileTypes: true }); } catch (e) {
    return json(res, 403, { error: `读不了这个目录：${e.code || e.message}` });
  }

  const SKIP = new Set(['node_modules', '.git', '$RECYCLE.BIN', 'System Volume Information', 'AppData']);
  const dirs = [], files = [];
  for (const d of names) {
    if (d.isSymbolicLink()) continue;                 // 不跟随
    const full = path.join(abs, d.name);
    if (d.isDirectory()) {
      if (SKIP.has(d.name)) continue;                 // 不列，但不算错误
      dirs.push({ name: d.name, path: full, dir: true });
    } else {
      files.push({ name: d.name, path: full, dir: false });
    }
  }
  // 目录在前，文件只留几个特征文件（够判断"这是不是一个工程"就行，不需要全列）
  const canary = files.filter(f => /^(package\.json|\.git|README\.md|pom\.xml|go\.mod|Cargo\.toml|requirements\.txt|pyproject\.toml|composer\.json|.*\.csproj)$/i.test(f.name));
  dirs.sort((a, b) => a.name.localeCompare(b.name, 'zh'));
  canary.sort((a, b) => a.name.localeCompare(b.name));

  const entries = [...dirs, ...canary].slice(0, 500);
  const truncated = dirs.length + canary.length > 500;
  const parent = path.dirname(abs) === abs ? null : path.dirname(abs);

  return json(res, 200, {
    path: abs, parent, entries,
    total: dirs.length, truncated,
    // 判断"这层能不能当体检目标"的依据，前端靠它决定要不要亮"就用这个目录"
    isProject: canary.some(f => /^(package\.json|pom\.xml|go\.mod|Cargo\.toml|pyproject\.toml|requirements\.txt|composer\.json)$/i.test(f.name)) || fs.existsSync(path.join(abs, '.git')),
  });
}

function handleRuns(req, res) {
  if (!fs.existsSync(RUNS)) return json(res, 200, { runs: [] });
  const runs = fs.readdirSync(RUNS)
    .filter(d => fs.existsSync(path.join(RUNS, d, 'trace.ndjson')))
    .sort().reverse().slice(0, 30)
    .map(d => {
      const ev = readTrace(path.join(RUNS, d));
      const start = ev[0]?.meta || {};
      const final = ev.find(e => e.kind === 'final');
      return {
        runId: d, goal: start.goal, target: start.target, mode: start.mode,
        steps: ev.length, status: final?.status,
        usage: final?.usage || { prompt: 0, completion: 0 },
      };
    });
  return json(res, 200, { runs });
}

function handleTrace(req, res, url) {
  const runId = url.searchParams.get('run');
  const dir = runId ? path.join(RUNS, runId) : null;
  if (!dir || !dir.startsWith(RUNS) || !fs.existsSync(path.join(dir, 'trace.ndjson'))) {
    return json(res, 404, { error: '找不到这次运行' });
  }
  return json(res, 200, { events: readTrace(dir) });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  try {
    if (req.method === 'GET' && url.pathname === '/api/runs') return handleRuns(req, res);
    if (req.method === 'GET' && url.pathname === '/api/fs') return handleFs(req, res, url);
    if (req.method === 'POST' && url.pathname === '/api/checkup') return await handleCheckup(req, res);
    if (req.method === 'GET' && url.pathname === '/api/replay') return handleReplay(req, res, url);
    if (req.method === 'GET' && url.pathname === '/api/trace') return handleTrace(req, res, url);
    if (req.method === 'POST' && url.pathname === '/api/run/stream') return await handleRunStream(req, res);
    if (req.method === 'POST' && url.pathname === '/api/run') return await handleRun(req, res);
    if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res, url.pathname);
    return json(res, 405, { error: 'method not allowed' });
  } catch (e) {
    // 500 必须留痕。否则前端只看到"跑不起来"，服务端一片空白，
    // 事后完全不知道哪个请求、哪一行炸的。
    logLine('error', `请求处理失败 ${req.method} ${req.url}：${e.message}`, {
      stack: (e.stack || '').split('\n').slice(0, 3),
    });
    if (!res.headersSent) return json(res, 500, { error: e.message });
    res.end();
  }
});

function openBrowser(url) {
  const cmd = process.platform === 'win32'
    ? ['cmd', ['/c', 'start', '', url]]
    : process.platform === 'darwin'
      ? ['open', [url]]
      : ['xdg-open', [url]];
  try {
    spawn(cmd[0], cmd[1], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  } catch { /* 拉不起浏览器不算错误，地址已经打出来了 */ }
}

// 端口被占时，先问一句"那个占端口的是不是我自己"。
// 这两种情况处置完全相反：
//   是我自己  → 什么都不用做，直接把浏览器指向它。再起一个只会报错，用户以为工具坏了。
//   是别的程序 → 必须明说端口被谁占了，否则用户会一直点、一直失败、不知道为什么。
async function probeExisting() {
  try {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 1500);
    const r = await fetch(`http://127.0.0.1:${PORT}/api/runs`, { signal: ac.signal });
    clearTimeout(t);
    if (r.status !== 200) return { mine: false, status: r.status };

    const body = await r.json().catch(() => null);

    // 认标记头是准的。但还要兜一层：升级前启动的旧实例不发这个头，
    // 会被误判成"别的程序占了我的端口"，然后让人去改端口 —— 而正确做法是直接用那个。
    // 判据放得很窄：必须是 /api/runs 且返回 {runs: [...]} 这个形状。
    // 不认识的接口一律当别人的，宁可误报也不要去乱认。
    const looksLikeUs = r.headers.get(MARKER) === MARKER_VALUE
      || (body && Array.isArray(body.runs));

    if (!looksLikeUs) return { mine: false, status: r.status };
    return { mine: true, runs: body?.runs?.length ?? 0 };
  } catch (e) {
    return { mine: false, error: e.message };
  }
}

server.on('error', async (e) => {
  if (e.code !== 'EADDRINUSE') {
    logLine('error', `服务监听失败：${e.code} ${e.message}`);
    process.exitCode = 1;
    return;
  }

  const probe = await probeExisting();
  const url = `http://127.0.0.1:${PORT}`;

  if (probe.mine) {
    logLine('warn', `端口 ${PORT} 已被本工具的另一个实例占用，直接用那个`, { runs: probe.runs });
    console.log(`\n  已经有一个在跑了（${probe.runs} 条历史记录）`);
    console.log(`  ${url}\n`);
    console.log('  不用开第二个，直接用上面这个地址。');
    console.log('  想重启就先把它关掉：任务管理器里结束 node.exe，或关掉那个黑窗口。\n');
    if (process.argv.includes('--open')) openBrowser(url);
    process.exit(0);
  }

  logLine('error', `端口 ${PORT} 被别的程序占用`, { detail: probe.error || `HTTP ${probe.status}` });
  console.log(`\n  端口 ${PORT} 被别的程序占用了，起不来。`);
  console.log(`  换一个端口：set PORT=7799 && node bin/server.mjs\n`);
  process.exit(1);
});

server.listen(PORT, '127.0.0.1', () => {
  const url = `http://127.0.0.1:${PORT}`;

  // 先看上次是怎么没的，再记这次的启动 —— 顺序反了就把上一次的痕迹盖掉了。
  const prev = inspectLastSession();

  logLine('info', `服务已启动 ${url}`, { pid: process.pid, portSource: process.env.PORT ? 'env' : 'default' });
  console.log(`\n  工程化体检 agent 已启动`);
  console.log(`  ${url}`);
  // 端口来源要说出来。
  // 现场：环境里有个残留的 PORT=7799，于是启动出来的是 7799，
  // 而打印的地址只有端口——两个实例各在 7788 / 7799，人完全看不出为什么。
  // 端口不是默认值时，必须交代它是从哪来的。
  if (process.env.PORT) {
    console.log(`  ! 端口来自环境变量 PORT=${process.env.PORT}（不是默认的 7788）`);
  }
  console.log(`  日志 ${LOGFILE}\n`);

  if (prev) {
    if (prev.lookedLikeCrash) {
      // 这种情况才算真线索：上次有异常记录，且没有正常退出
      console.log(`  ! 上次（${prev.startedAt} 启动）有异常记录，且没有正常退出。`);
      for (const l of prev.errors) console.log('      ' + l.slice(0, 160));
    } else {
      // 不喊"崩了"。Windows 上关窗口、被强杀都会走到这里，分不开就别装能分开。
      console.log(`  · 上次（${prev.startedAt} 启动）没留下退出记录（没有异常）。`);
      console.log('    关窗口、被强杀都会这样，属于正常现象。');
    }
    if (prev.tail.length) {
      console.log('    那次的最后几条：');
      for (const l of prev.tail) console.log('      ' + l.slice(0, 160));
    }
    console.log('');
    logLine(prev.lookedLikeCrash ? 'warn' : 'info',
      prev.lookedLikeCrash ? '上次会话有异常且非正常退出' : '上次会话未留退出记录（无异常）',
      { startedAt: prev.startedAt, errors: prev.errors.length });
  }

  // 真实模式的前置条件，启动时就说清楚。
  // 上一次栽在这里：key 只存在于我那个 shell 的 export 里，
  // 换了进程读的是凭证文件里的旧 key，于是"真实模式全挂"，
  // 而报告只显示 NO_FINAL_EVENT，看起来像模型不听话。
  const dsh = resolveDsh();
  console.log(dsh ? `  harness  ${dsh.root}` : '  harness  没找到（用 DSH_ROOT 指定安装目录）');
  if (readApiKey()) {
    console.log('  凭证     已读到\n');
  } else {
    console.log('  凭证     没读到 —— 真实模式会失败。');
    console.log('           写在 ~/.dsh/.credentials.yaml 的 refs.DEEPSEEK_API_KEY，');
    console.log('           或设环境变量 DEEPSEEK_API_KEY。预演模式不受影响。\n');
  }

  // 双击入口用：--open 才会自动拉起浏览器。
  // 默认不拉，是为了让 CLI / 自测 / 多开时不被弹窗打断。
  if (process.argv.includes('--open')) openBrowser(url);
});

// ---------- 不许静默死 ----------
// 这个服务被杀过一次，stderr 全空，事后完全无法判断死因。
// 现在：异常一律落盘 + 打到控制台，并且**不退出** ——
// 一个请求出错不该让整个工具下线。
process.on('uncaughtException', (e) => {
  logLine('error', `未捕获异常（服务继续运行）：${e.message}`, { stack: (e.stack || '').split('\n').slice(0, 3) });
});
process.on('unhandledRejection', (r) => {
  const msg = r instanceof Error ? r.message : String(r);
  logLine('error', `未处理的 Promise 拒绝（服务继续运行）：${msg}`);
});
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => {
    logLine('warn', `收到 ${sig}，服务退出`, { pid: process.pid });
    process.exit(0);
  });
}
