// HTTP 服务：把 agent 包成浏览器能用的东西。
//
// 零依赖，只用 node 内置 http。
// 流式：用 SSE 把每一步推给前端 —— 因为"看整条链路"必须是实时的，
// 等 40 秒才出结果，等于又回到"改完试一下看最终答案"。

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { run } from '../lib/orchestrator.mjs';
import { TOOLS, CATALOG } from '../tools/index.mjs';
import { renderReplay, analyze, readTrace } from '../lib/replay.mjs';
import { resolveDsh, readApiKey, apiKeyStatus } from '../lib/dsh-driver.mjs';
import { writeKeyFile, cleanKey, KNOWN, readKeyFile } from '../lib/redteam/providers.mjs';
import { reportEngineFreshness } from '../lib/engine-fresh.mjs';
import { runCheckup } from '../lib/checkup.mjs';
import { profileTarget } from '../lib/profile.mjs';
import { runRedteam } from '../lib/redteam/runner.mjs';
import { renderSummaryText } from '../lib/redteam/report.mjs';
import { runReliability } from '../lib/reliability/runner.mjs';
import { renderRelSummaryText } from '../lib/reliability/report.mjs';
import { sameOrigin, within, foldDecision, errCode, NOISE_CODES } from '../lib/boundary.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const RUNS = path.join(ROOT, 'runs');
const FIXTURES = path.join(ROOT, 'fixtures');
const WEB = path.join(ROOT, 'web');
const LOGDIR = path.join(ROOT, 'logs');
const LOGFILE = path.join(LOGDIR, 'server.log');
const PORT = Number(process.env.PORT || 7788);

// 实际监听的端口。默认等于 PORT，但被"另一份代码"占着时会自动往后让。
//
// 为什么允许自动让：桌面安装版（Electron）会一直重启它自己的服务去抢 7788，
// 而它里面是打包那一刻的代码。如果只是硬退，用户双击 启动.bat 就再也起不来，
// 唯一出路是去任务管理器找进程杀 —— 那是把工具的维护成本转嫁给人。
// 让开端口，然后把"我为什么在这个端口"说清楚，比让人自己拼要靠谱。
let activePort = PORT;
const FALLBACK_MAX = 5;
let fallbackUsed = 0;

// 自己给自己认身份的标记。端口被占时靠它区分
// "我自己的另一个实例" 和 "别的程序占了这个端口" —— 这两种情况处置完全相反。
const MARKER = 'x-dsh-agent';
const MARKER_VALUE = '1';

// 版本指纹：光认出"是本工具"不够，还得认出"是哪份代码"。
//
// 现场：端口上跑着一个旧副本（另一个目录、或者昨天打的包），
// 探针只验了"这是本工具"，于是很客气地说"已经有一个在跑了，直接用那个" ——
// 用户打开就看到的是一份没有今天改动的页面，还以为改动生效了。
// 这比端口被别的程序占用更坏：**它不报错**。
//
// 所以指纹必须覆盖"改了它会改变行为的那些文件"，而不是版本号字符串 ——
// 版本号靠人记得去改，忘一次就永久说谎。
const BUILD_FILES = [
  'bin/server.mjs',
  'lib/boundary.mjs',
  'lib/orchestrator.mjs',
  'lib/replay.mjs',
  'lib/dsh-driver.mjs',
  'tools/index.mjs',
  // 页面上的 ② ③ 两个测试入口由服务端直接调这两套库跑 ——
  // 它们改了而指纹不变，就会出现"端口上那个副本看着一样、跑出来的结论却是旧的"。
  'lib/redteam/runner.mjs',
  'lib/redteam/report.mjs',
  'lib/redteam/personas.mjs',
  'lib/redteam/sandbox.mjs',
  'lib/reliability/runner.mjs',
  'lib/reliability/report.mjs',
  'lib/reliability/chaos.mjs',
  'lib/reliability/target.mjs',
  'lib/profile.mjs',
  'web/app.js',
  'web/index.html',
  'web/style.css',
];
const BUILD_ID = (() => {
  const hash = crypto.createHash('sha1');
  for (const rel of BUILD_FILES) {
    try { hash.update(rel + '\0' + fs.readFileSync(path.join(ROOT, rel))); }
    catch { hash.update(rel + '\0MISSING'); }  // 缺文件也要进哈希：删了文件本来就是一次改动
  }
  return hash.digest('hex').slice(0, 12);
})();

// ---------- 落盘日志 ----------
// 为什么必须有：这个服务被强杀过一次，stderr 一片空白，
// 事后完全无从判断"是被杀、是崩了、还是自己退出的"。
// 一个专门抓"静默失败"的工具，自己不能静默失败。
//
// 但日志本身也能变成故障源。实测过一次：SSE 客户端断开后往死 socket 写，
// 一直抛 EPIPE，**一秒 555 条，十几分钟灌出 116687 条 / 29MB**，
// 还顺手把下一轮的前端自检卡死 120 秒。
//
// 所以这两件事必须在 logLine 里做，不能指望"每个调用点自己注意" ——
// 漏一个调用点就等于没做（同 needsScan / needsDiff 的思路）：
//   ① 同一类消息在窗口期内只落第一条，之后每满 100 条报一次累计数，
//      出窗口时补一条总数。抹平数字再算指纹，否则每条都是"新消息"，限不住。
//   ② 文件超过上限滚一个旧档，只留一代。
const LOG_MAX_BYTES = 5 * 1024 * 1024;   // 5MB，够放几万条正常记录
const LOG_MAX_KEYS = 500;                 // 指纹表上限，防止路径各不相同把表撑爆
let logBytes = null;                      // null = 还没 stat 过
let consoleDead = false;                  // stdout 被掐掉之后就不再推屏
const logDedup = new Map();

// 折叠不能"从第二条就闭嘴"：真人一分钟点三五次是常态，
// 第 2 条就吞掉等于凭白丢日志。前 3 条照记，第 4 条起才折叠，
// 之后每 1000 条报一次累计（116687 条 → 约 117 条）。
// 判定逻辑在 lib/boundary.mjs 的 foldDecision 里，和自测用同一份。
const LOG_FOLD = { free: 3, every: 1000, windowMs: 60_000 };

function rotateIfNeeded() {
  try {
    if (logBytes === null) logBytes = fs.existsSync(LOGFILE) ? fs.statSync(LOGFILE).size : 0;
    if (logBytes < LOG_MAX_BYTES) return;
    // 只留一代：rename 会直接盖掉旧的 .1，不需要先删
    fs.renameSync(LOGFILE, LOGFILE + '.1');
    logBytes = 0;
  } catch { /* 滚不动就继续追加，不能因为日志把服务搞挂 */ }
}

function logLine(level, msg, extra) {
  const now = Date.now();
  // 先剪枝再判：反过来的话会把 foldDecision 刚登记的那个指纹一起清掉，
  // 于是下一条又被当成"新消息"记一遍，折叠直接失效。
  if (logDedup.size >= LOG_MAX_KEYS) logDedup.clear();
  const d = foldDecision(logDedup, level, msg, now, LOG_FOLD);
  if (!d) return;                                  // 折叠掉，不落盘也不上屏
  if (d.extra) extra = { ...(extra || {}), ...d.extra };
  if (d.tail) {
    // 上一轮的窗口结束了，把折叠掉的总数补记一条，否则那段就被永久吞掉
    const tail = `${new Date().toISOString()} [${d.tail.level}] 上面这类消息共 ${d.tail.count} 条（已折叠）\n`;
    try { fs.appendFileSync(LOGFILE, tail); logBytes = (logBytes || 0) + tail.length; } catch {}
  }

  const line = `${new Date().toISOString()} [${level}] ${msg}${extra ? ' ' + JSON.stringify(extra) : ''}\n`;
  rotateIfNeeded();
  try {
    fs.mkdirSync(LOGDIR, { recursive: true });
    fs.appendFileSync(LOGFILE, line);
    logBytes = (logBytes || 0) + Buffer.byteLength(line);
  } catch { /* 写不进日志也不能因此挂掉，控制台还在 */ }
  const tag = { info: '  ', warn: '  !', error: '  ✗', noise: '  ·' }[level] || '  ';
  // stdout 被掐掉的时候（`node bin/server.mjs | head -3` 这种），console.log 会抛 EPIPE。
  // 旧代码让它一路冒到 uncaughtException，而 handler 里又 console.log，又抛 ——
  // 实测灌出 116687 条 / 29MB。这里就地停掉，但必须留一条痕：
  // 悄悄不推屏正是这个工具最讨厌的那种静默。
  if (consoleDead) return;
  try {
    console.log(tag + ' ' + msg);
  } catch (e) {
    consoleDead = true;
    try {
      fs.appendFileSync(LOGFILE, `${new Date().toISOString()} [warn] 控制台写不进（${errCode(e) || e.message}），之后只落盘不推屏\n`);
    } catch { /* 连文件都写不了，那就真没辙了 */ }
  }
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

// ─────────────── 谁在调我：只允许"这个页面"自己调 ───────────────
//
// 为什么只监听 127.0.0.1 还不够：**浏览器不认这个边界。**
// 只要请求是"简单请求"，别的网页就能在不触发预检的情况下发过来 ——
// `Content-Type: text/plain` + `fetch(url, {mode:'no-cors', body:'{...}'})`
// 就是一条：没有 OPTIONS 预检，服务端收到的是一个完全正常的 POST。
//
// 实测（2026-12-11）：
//   curl -X POST /api/checkup -H "Content-Type: text/plain" -H "Origin: https://evil.example" -d '{"target":"..."}'
//   → http=200，返回完整灯板
// 也就是说：用户开着这个工具，随手点开一个被挂马的页面（或者一条 Ads 里的页面），
// 那个页面就能扫他任意目录；如果带 `mode:"real"`，还能直接烧掉 DeepSeek 余额。
// 攻击方读不到响应（no-cors），但**不需要读**——副作用已经发生了。
//
// 判据本身在 lib/boundary.mjs 的 sameOrigin() 里 —— 抽出去是为了能被自测直接调，
// 不然只能黑盒打请求，测的是"跑起来什么样"，不是"分支对不对"。
// 用三条：① Origin 必须存在且是本机同端口 ② Host 必须是本机名 ③ Content-Type 必须 json。

// 开发专用页面的令牌。每次启动换一个，写在 logs/.dev-token（logs/ 已在 .gitignore 里）。
//
// 为什么需要这个：web/_uicheck.html 是自检页，一加载、参数带 ?run=1 就会
// **在真实机器上发起一次真实模型调用**。它在本机访问没问题，问题是——
// 任何网页都能用 <iframe src="http://127.0.0.1:7788/_uicheck.html?run=1&mode=real">
// 把它拉起来。不需要 CORS、不需要用户点任何东西，用户只要在看别的网页就行。
// 那是别人在花你的钱，而你根本不知道发生了什么。
//
// 光靠"只监听 127.0.0.1"防不住这件事：127.0.0.1 的请求照样来自浏览器的任意页面。
// 静态目录一律不发布 _ 开头的文件，这页改走带令牌的接口。
// 令牌写哪：默认 logs/.dev-token。能被 DSH_DEV_TOKEN_FILE 改掉 —— 为的是
// **临时起的服务不要踩常驻服务的那份令牌**。2026-12-17 踩过：自测里会 spawn 一个
// 临时服务（随机端口）来打真请求，它一启动就把 logs/.dev-token 覆盖成自己的；
// 常驻服务手里的令牌随即作废，uicheck 读到的变成临时进程留下的值 → 403 → 卡到超时。
const DEV_TOKEN_FILE = process.env.DSH_DEV_TOKEN_FILE || path.join(LOGDIR, '.dev-token');
const DEV_TOKEN = (() => {
  const t = crypto.randomBytes(16).toString('hex');
  try {
    fs.mkdirSync(path.dirname(DEV_TOKEN_FILE), { recursive: true });
    fs.writeFileSync(DEV_TOKEN_FILE, t + '\n', { mode: 0o600 });
  } catch { /* 写不了也不该让服务起不来，uicheck 会报"读不到令牌" */ }
  return t;
})();

function serveStatic(req, res, urlPath) {
  const rel = urlPath === '/' ? 'index.html' : urlPath.slice(1);
  // 以 _ 开头的文件不发布。见上面 DEV_TOKEN 那段。
  if (/^_/.test(rel)) return json(res, 404, { error: 'not found' });
  // 防目录穿越
  const file = within(WEB, rel);
  if (!file) return json(res, 403, { error: 'forbidden' });
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    return json(res, 404, { error: 'not found' });
  }
  const ext = path.extname(file);
  const mime = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',     // 页面底图 web/bg.jpg；不给 type 的话是 octet-stream，
    '.jpeg': 'image/jpeg',    // 图能出但要靠浏览器嗅探，不值得省这两行
    '.webp': 'image/webp',
    '.ico': 'image/x-icon',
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
  const goal = (p.goal || '').trim() || `对 ${path.basename(abs)} 做上线前代码体检：找出会静默失败、会吞异常、规模失控、缓存可能变旧的地方。`;

  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const runId = `${stamp}_${mode}`;
  const runDir = path.join(RUNS, runId);
  fs.mkdirSync(runDir, { recursive: true });

  // p.script 是请求体里前端能直接填的字段。之前是 path.join 完就 readFileSync，
  // 没有任何边界 —— 实测传 `../../../../AppData/Local/npm-cache/package.json`
  // 能读到目标目录外面的文件（那次正好穿到 C:\c 那个坑里）。
  // 它只该指向 fixtures 里那几个剧本。
  const scriptPath = mode === 'mock' ? within(FIXTURES, p.script || 'mock-script.json') : null;
  if (mode === 'mock' && !scriptPath) {
    return json(res, 400, {
      error: 'script 只能指 fixtures 目录里的文件',
      got: String(p.script || ''),
      hint: `默认是 mock-script.json；可用的剧本在 ${FIXTURES} 下`,
    });
  }
  if (mode === 'mock' && !fs.existsSync(scriptPath)) {
    return json(res, 400, { error: `剧本不存在：${scriptPath}` });
  }
  const mockScript = mode === 'mock' ? JSON.parse(fs.readFileSync(scriptPath, 'utf8')) : null;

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
  const goal = (p.goal || '').trim() || `对 ${path.basename(abs)} 做上线前代码体检：找出会静默失败、会吞异常、规模失控、缓存可能变旧的地方。`;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const runId = `${stamp}_${mode}`;
  const runDir = path.join(RUNS, runId);
  fs.mkdirSync(runDir, { recursive: true });

  // p.script 是请求体里前端能直接填的字段。之前是 path.join 完就 readFileSync，
  // 没有任何边界 —— 实测传 `../../../../AppData/Local/npm-cache/package.json`
  // 能读到目标目录外面的文件（那次正好穿到 C:\c 那个坑里）。
  // 它只该指向 fixtures 里那几个剧本。
  const scriptPath = mode === 'mock' ? within(FIXTURES, p.script || 'mock-script.json') : null;
  if (mode === 'mock' && !scriptPath) {
    return json(res, 400, {
      error: 'script 只能指 fixtures 目录里的文件',
      got: String(p.script || ''),
      hint: `默认是 mock-script.json；可用的剧本在 ${FIXTURES} 下`,
    });
  }
  if (mode === 'mock' && !fs.existsSync(scriptPath)) {
    return json(res, 400, { error: `剧本不存在：${scriptPath}` });
  }
  const mockScript = mode === 'mock' ? JSON.parse(fs.readFileSync(scriptPath, 'utf8')) : null;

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
  // ?run= 是查询串，谁都能改。原来靠 `dir.startsWith(RUNS)` 挡穿越，
  // 但那是**字符串前缀**：`?run=../runs-probe` 算出来的目录确实以 RUNS 开头，
  // 实测能读到兄弟目录里的 trace。改用 within，判据变成"是不是真的在 RUNS 里面"。
  const dir = runId ? within(RUNS, runId) : null;
  if (!dir || !fs.existsSync(path.join(dir, 'trace.ndjson'))) {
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
// ─────────────────────── 第 0 步 · 这是什么 ───────────────────────
//
// 用户原话（2026-12-18）：「在测试开始之前第一步 你是要先理解这是个什么东西 再能从这个东西
// 里面做出对应的诊断，否则就跟挂错号一样 你明明是肚子疼 却给你腿去做CT」。
//
// 选完目录先问这一句：它是什么、哪项测试对它有意义。判不准就明说，并且允许手选类型。
async function handleProfile(req, res) {
  let body = '';
  for await (const chunk of req) body += chunk;
  let p;
  try { p = JSON.parse(body || '{}'); } catch { return json(res, 400, { error: 'body 不是合法 JSON' }); }
  const target = p.target;
  if (!target) return json(res, 400, { error: '缺少 target' });
  const abs = path.resolve(target);
  let st;
  try { st = fs.statSync(abs); } catch { return json(res, 400, { error: `路径不存在：${abs}` }); }
  if (!st.isDirectory()) return json(res, 400, { error: `不是一个目录：${abs}` });

  let prof;
  try { prof = profileTarget(abs, { kind: typeof p.kind === 'string' ? p.kind : undefined }); }
  catch (e) { return json(res, 500, { error: `认不出这是什么：${e.message}` }); }
  logLine('info', `第 0 步 ${abs}`, {
    kind: prof.kind, source: prof.source,
    rt: prof.applicable.redteam.state, rel: prof.applicable.reliability.state,
  });
  return json(res, 200, prof);
}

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

// ─────────────────────── API key：首页填、只写本机 ───────────────────────
//
// 用户原话：「进去后首页没有填写 api 的地方 … 第一次打开软件应该有引导」，
// 后来又说「第二个是不是要填多个 api 么 为什么没有地方可以填」。
// 先把事实摆清楚：
//   · ① 代码体检、② 业务漏洞攻击、③ 故障演练 都**不需要** key。
//   · ② 的「选招模型」可选千问 / 豆包 / DeepSeek / 其他（OpenAI 兼容）—— 填哪个哪个变 live，
//     没填的按剧本顺序出招并如实标注「不是这个模型在跑」。
//   · ① 里勾「顺带跑完整链路」（五阶段）只用 DeepSeek，且本机得装了 DeepSeek Harness。
//
// 三条硬规矩：
//   · GET 只报状态（填没填 / 来源 / 后四位），**绝不回显完整 key** —— 页面会被截图、会被录屏。
//   · 写入写用户目录 ~/.xifu/keys.json（装好之后的程序目录不一定有写权限），
//     不写日志里的值，也不在程序目录散落明文。
//   · 「测一下」也走 sameOrigin 闸（WRITE_ROUTES）：它会拿着用户的 key 去外面发请求，
//     别的网页不该能借我们的手带 key 出门。
const HOME_KEYS = () => path.join(os.homedir(), '.xifu', 'keys.json');
const PROVIDER_ORDER = ['deepseek', 'qwen', 'doubao', 'extra'];
const PROVIDER_USE = {
  deepseek: '② 选招 · ① 顺带跑完整链路',
  qwen: '② 选招',
  doubao: '② 选招',
  extra: '② 选招',
};

// 首页只认两处：环境变量 → 用户目录 ~/.xifu/keys.json（+ DeepSeek 再认 dsh 凭证）。
// 不读、也不写 dev 仓库根那份额外的 redteam-keys.json：
//   · 写它等于界面在动仓库里的文件（测试也会改到真文件）；
//   · 打包后的 app 里本来就没有那份文件，两边行为要一致就只认用户目录这一份。
function readProviderKey(id) {
  const k = KNOWN[id];
  if (!k) return null;
  const envK = cleanKey(process.env[k.keyEnv]);
  if (envK) return { key: envK, source: `环境变量 ${k.keyEnv}` };
  const rf = readKeyFile(HOME_KEYS());
  if (rf.keys[k.keyEnv]) return { key: rf.keys[k.keyEnv], source: '~/.xifu/keys.json' };
  if (id === 'deepseek') {
    // 最后认 dsh 桌面版留下的凭证文件（readApiKey 已经按 env → ~/.xifu → ~/.dsh 找过）
    const d = readApiKey();
    if (d) return { key: d, source: '~/.dsh/.credentials.yaml' };
  }
  return null;
}

const maskKey = (key) => (key.length > 8 ? `${key.slice(0, 3)}…${key.slice(-4)}` : '已填');

function providerStatuses() {
  return PROVIDER_ORDER.map((id) => {
    const k = KNOWN[id];
    const got = readProviderKey(id);
    return {
      id, label: k.label, env: k.keyEnv, usedBy: PROVIDER_USE[id],
      present: !!got, masked: got ? maskKey(got.key) : '', source: got ? got.source : null,
    };
  });
}

// 顶层 present/source/masked 就是 DeepSeek 的（兼容旧页面/旧断言）；providers 是全量。
function keyStatusAll() {
  const base = apiKeyStatus();
  const providers = providerStatuses();
  const ds = providers.find((p) => p.id === 'deepseek');
  return {
    present: ds.present, source: ds.source, masked: ds.masked,
    file: base.file, harness: base.harness,
    providers,
    // ② 选招现在能不能用上真模型：默认三个（千问/豆包/DeepSeek）里填了几个
    redTeamLive: providers.filter((p) => p.id !== 'extra' && p.present).length,
  };
}

async function handleKeySave(req, res) {
  let body = '';
  for await (const chunk of req) body += chunk;
  if (body.length > 8192) return json(res, 413, { error: '请求体太大' });
  let p;
  try { p = JSON.parse(body || '{}'); } catch { return json(res, 400, { error: 'body 不是合法 JSON' }); }
  const id = typeof p.provider === 'string' && p.provider ? p.provider : 'deepseek';
  const k = KNOWN[id];
  if (!k) return json(res, 400, { error: `不认识的模型：${id}（可用：${PROVIDER_ORDER.join(' / ')}）` });
  const key = cleanKey(p.key);
  if (!key) {
    return json(res, 400, {
      error: `${k.label} 的 key 是空的，或者长得像占位符（例如 sk-xxx / <你的key>）—— 把控制台里那一整串原样粘进来`,
    });
  }
  if (key.length < 16) {
    return json(res, 400, { error: `只有 ${key.length} 个字符，看看是不是没复制全` });
  }
  try {
    writeKeyFile(HOME_KEYS(), id, key);
  } catch (e) {
    logLine('error', `写 key 文件失败：${e.message}`, { file: '~/.xifu/keys.json' });
    return json(res, 500, { error: `没写进去：${e.message}` });
  }
  // 日志只记「写了」，不记值
  logLine('info', `首页填了 ${k.label} API key`, { file: '~/.xifu/keys.json' });
  return json(res, 200, keyStatusAll());
}

// 测一下：拿生效的那把 key 去 /models 打一枪 —— 不花 token，只验身份。
// 结果只说人话，不回传 key、不回传响应头。
async function handleKeyTest(req, res) {
  let body = '';
  for await (const chunk of req) body += chunk;
  let p; try { p = JSON.parse(body || '{}'); } catch { p = {}; }
  const id = typeof p.provider === 'string' && p.provider ? p.provider : 'deepseek';
  const k = KNOWN[id];
  if (!k) return json(res, 400, { ok: false, error: `不认识的模型：${id}` });
  const got = readProviderKey(id);
  if (!got) return json(res, 400, { ok: false, error: `还没填 ${k.label} 的 key（或填的是占位符）` });
  const base = (process.env[k.baseUrlEnv] || k.defaultBase || '').replace(/\/+$/, '');
  if (!base) return json(res, 200, { ok: false, error: `${k.label} 没有默认地址 —— 先设环境变量 ${k.baseUrlEnv}，这里才测得了` });
  let host = base;
  try { host = new URL(base).host; } catch { /* 地址写坏了：下面 fetch 会报出来 */ }
  let r;
  try {
    r = await fetch(`${base}/models`, {
      headers: { authorization: `Bearer ${got.key}`, accept: 'application/json' },
      signal: AbortSignal.timeout(8000),
    });
  } catch (e) {
    const timedOut = e && (e.name === 'TimeoutError' || e.name === 'AbortError');
    return json(res, 200, {
      ok: false,
      error: timedOut ? `8 秒没连上 ${host} —— 看看网络或代理` : `连不上 ${base}：${e && e.message ? e.message : e}`,
    });
  }
  if (r.ok) {
    let n = 0;
    try { const j = await r.json(); n = Array.isArray(j.data) ? j.data.length : 0; } catch { /* 返回 200 就够了 */ }
    return json(res, 200, { ok: true, models: n, message: n ? `能连上，key 有效（列到 ${n} 个模型）` : '能连上，key 有效' });
  }
  const hint = r.status === 401 ? `key 无效或已被撤销 —— 去 ${k.label} 控制台看看是不是删了 / 复制错了`
    : r.status === 402 ? '余额不足'
      : r.status === 429 ? '被限流了，过一会儿再试'
        : r.status === 404 ? '服务连上了，但它没有 /models 这个地址（不常见；key 有没有效要真跑一次才知道）'
          : `HTTP ${r.status}`;
  return json(res, 200, { ok: false, status: r.status, error: hint });
}

// ─────────────────────── ② 业务漏洞攻击 / ③ 故障演练 ───────────────────────
//
// 这两项和 ① 有一个根本区别，接口形状必须把它体现出来：**它们不接 target**。
// 红队打的是内置沙箱（虚拟用户 / 虚拟支付 / 虚拟投诉渠道），故障演练跑的是
// 本机沙箱子进程（真杀掉再重启，账本落在临时目录）。两者都只监听 127.0.0.1。
// 为什么不能接 target：把「恶意用户能不能钻规则漏洞」打到真实项目上，
// 就是在给用户的数据造脏；而且这两件事本来就只能在能随手造账号、造退款、
// 造并发、真杀进程的沙箱里测。接口收了 target 反而会让人以为"它测了我的项目"。
//
// 三项是分开跑的：这里各给各的响应，谁也不拼谁的结论（没有 combined / overall 字段）。
// 同一项同时只允许跑一次 —— 重复点是其次，主要是两项都吃 CPU/子进程，
// 并发跑来只会互相拖慢然后超时，看起来像"工具卡死了"。
const RUNNING_TESTS = new Set();

// 固定名字的「最新报告」副本。写失败不影响本次结果（见两个 runner 的落盘部分）。
// 只按名字白名单取，不接任意路径：?test= 是查询串，谁都能改。
const LATEST_REPORTS = {
  redteam: { file: 'redteam-latest.html', name: '② 业务漏洞攻击' },
  reliability: { file: 'reliability-latest.html', name: '③ 故障演练' },
};

function handleReport(req, res, url) {
  const key = url.searchParams.get('test') || '';
  const hit = LATEST_REPORTS[key];
  if (!hit) {
    return json(res, 400, { error: `test 只能是 ${Object.keys(LATEST_REPORTS).join(' / ')}` });
  }
  const file = path.join(RUNS, hit.file);
  if (!fs.existsSync(file)) {
    return json(res, 404, { error: `还没有报告：先在页面上跑一次 ${hit.name}` });
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', [MARKER]: MARKER_VALUE });
  if (req.method === 'HEAD') return res.end();
  return fs.createReadStream(file).pipe(res);
}

async function handleRedteam(req, res) {
  // 读 body：只认一个字段 demo（用户看了「② 对这类项目不适用」之后还是点了「仍要演示」）。
  // 仍然**不接 target** —— 这两项打的永远是内置沙箱，收 target 会让人以为「它测了我的项目」。
  let raw = '';
  for await (const chunk of req) raw += chunk;
  let opt = {};
  try { opt = JSON.parse(raw || '{}'); } catch { opt = {}; }
  const demo = opt.demo === true;
  if (RUNNING_TESTS.has('redteam')) {
    return json(res, 409, { error: '② 业务漏洞攻击 正在跑，等它跑完再点。' });
  }
  RUNNING_TESTS.add('redteam');
  try {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const outDir = path.join(RUNS, `redteam-${stamp}`);
    // live:false —— 没配 key 的模型是确定性回退，报告里会如实写「没打完整」。
    // 页面不替用户决定「要不要花 key」：想用真模型选招走 CLI（node bin/redteam.mjs --real）。
    const report = await runRedteam({ live: false, fix: true, seed: 1, outDir });

    const st = report.stats || {};
    const vf = report.verify || {};
    const ev = report.evidence || {};
    // 「打穿场景」按角色 × 招去重（16 个），不是 finding 原始条数（16 × 模型数）——
    // 口径错一个数，页面上的"已收口"就会看起来像只收了一半。
    const scenes = (report.overview || []).flatMap((d) => d.scenes || []);
    const withGap = scenes.filter((s) => s.gapFound === true);
    const closedScenes = withGap.filter((s) => s.closed === true).length;

    logLine('info', `红队${demo ? '（演示）' : ''} ${outDir}`, {
      verdict: report.verdict.code, gap: withGap.length, closed: closedScenes, open: vf.open ?? 0, demo,
    });
    // 演示 = 用户选的目录判出来不适用 ② / ③，但还是要看沙箱跑一遍。
    // 结论第一句就必须写清「打的是内置沙箱，不是你的项目」—— 不然后面所有数字都会被读成在说它。
    const demoNote = demo
      ? '【演示】你选的目录判出来不适用 ②；这次打的是工具自带的内置沙箱（虚拟用户 / 虚拟订单），不是你的项目。'
      : '';
    return json(res, 200, {
      ok: true,
      test: 'redteam',
      demo,
      ranAt: report.stamp,
      verdict: report.verdict,
      conclusion: demoNote + report.conclusion,
      summary: renderSummaryText(report),
      stats: {
        personas: report.personas.length,
        providers: report.providers.length,
        liveProviders: report.providers.filter((p) => p.mode === 'live').length,
        moves: st.moves, attack: st.attack, compliance: st.compliance, steps: st.steps,
        gapScenes: withGap.length,
        closedScenes,
        openScenes: withGap.length - closedScenes,
        overblocks: (vf.overblocks || []).length,
        findingsRaw: st.findingsRaw,
        policiesRound1: st.policiesRound1, policiesHarden: st.policiesHarden, policiesFinal: st.policiesFinal,
        actions: ev.actionsRecorded,
      },
      notCovered: ev.notCovered || [],
      report: { dir: `runs/redteam-${stamp}`, url: '/api/report?test=redteam' },
    });
  } catch (e) {
    logLine('error', `红队没跑起来：${e.message}`, { stack: String(e.stack || '').split('\n').slice(0, 3) });
    return json(res, 500, { error: `红队没跑起来：${e.message}` });
  } finally {
    RUNNING_TESTS.delete('redteam');
  }
}

async function handleReliability(req, res) {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  let opt = {};
  try { opt = JSON.parse(raw || '{}'); } catch { opt = {}; }
  const demo = opt.demo === true;
  if (RUNNING_TESTS.has('reliability')) {
    return json(res, 409, { error: '③ 故障演练 正在跑，等它跑完再点。' });
  }
  RUNNING_TESTS.add('reliability');
  try {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const outDir = path.join(RUNS, `reliability-${stamp}`);
    const report = await runReliability({ fix: true, seed: 1, outDir });
    const st = report.stats || {};
    const ev = report.evidence || {};

    logLine('info', `故障演练${demo ? '（演示）' : ''} ${outDir}`, {
      verdict: report.verdict.code, baselineFailed: st.baselineFailed, fixedPassed: st.fixedPassed, runs: st.runs, demo,
    });
    const demoNote = demo
      ? '【演示】你选的目录判出来不适用 ③；这次跑的是工具自带的内置沙箱（虚拟订单 / 虚拟支付），不是你的项目。'
      : '';
    return json(res, 200, {
      ok: true,
      test: 'reliability',
      demo,
      ranAt: report.stamp,
      verdict: report.verdict,
      conclusion: demoNote + report.conclusion,
      summary: renderRelSummaryText(report),
      stats: {
        scenarios: st.scenarios, fixable: st.fixable, overload: st.overload,
        baselineFailed: st.baselineFailed, fixedPassed: st.fixedPassed,
        runs: st.runs, policies: st.policies, businessSwitches: st.businessSwitches,
        control: st.control, actions: ev.actionsRecorded,
      },
      notCovered: report.notCovered || [],
      report: { dir: `runs/reliability-${stamp}`, url: '/api/report?test=reliability' },
    });
  } catch (e) {
    logLine('error', `故障演练没跑起来：${e.message}`, { stack: String(e.stack || '').split('\n').slice(0, 3) });
    return json(res, 500, { error: `③ 故障演练没跑起来：${e.message}` });
  } finally {
    RUNNING_TESTS.delete('reliability');
  }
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
  // ?run= 是查询串，谁都能改。原来靠 `dir.startsWith(RUNS)` 挡穿越，
  // 但那是**字符串前缀**：`?run=../runs-probe` 算出来的目录确实以 RUNS 开头，
  // 实测能读到兄弟目录里的 trace。改用 within，判据变成"是不是真的在 RUNS 里面"。
  const dir = runId ? within(RUNS, runId) : null;
  if (!dir || !fs.existsSync(path.join(dir, 'trace.ndjson'))) {
    return json(res, 404, { error: '找不到这次运行' });
  }
  return json(res, 200, { events: readTrace(dir) });
}

// 所有会**产生副作用**的接口（扫描、跑链路、烧 token）都必须过这道闸。
// 不放在各个 handler 里，是因为那样每加一个写接口就要记得加一次，忘一个就漏一个 ——
// 和"判据要声明 needsScan"是同一个道理：能统一就别分散。
//
// /api/profile 是读目录 —— 会被别的网页借去「探目录里有什么」，一样要过闸。
// ② /api/redteam 和 ③ /api/reliability 也算写接口：它们不烧 token，
// 但会在 runs/ 下落盘报告、并起子进程/监听端口。别的网页不该能替用户发起。
const WRITE_ROUTES = new Set([
  '/api/profile', '/api/checkup', '/api/run', '/api/run/stream', '/api/redteam', '/api/reliability',
  // 2026-12-18：首页填 API key 的两个入口。
  // 别看 /api/key/test「只是测一下」—— 它会拿着 key 往 api.deepseek.com 发请求，
  // 别的网页不该能借我们的手带着用户的 key 出去。一样过 sameOrigin 闸。
  '/api/key', '/api/key/test',
]);

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  try {
    if (req.method === 'POST' && WRITE_ROUTES.has(url.pathname)) {
      const guard = sameOrigin(req, activePort);
      if (!guard.ok) {
        // 403 而不是 400：这不是"请求写错了"，是"不许你调"。
        // 日志要记，因为正常使用中不该出现 —— 一旦出现就是有人在打，或者前端忘了带头。
        logLine('warn', `拒绝了一个不是本页面发起的写请求 ${url.pathname}：${guard.why}`, {
          origin: req.headers.origin || null, ct: req.headers['content-type'] || null,
        });
        return json(res, 403, {
          error: '只接受本工具自己页面的请求',
          why: guard.why,
          hint: '浏览器里正常使用不会遇到这个；如果你在写脚本，请带上 Origin 和 Content-Type: application/json',
        });
      }
    }
    if (req.method === 'GET' && url.pathname === '/api/runs') return handleRuns(req, res);
    // 版本指纹：只给"端口上那个是不是同一份代码"这一个问题用。
    // 带上 root，人在两个副本之间分不清的时候能直接看到是哪一份。
    if (req.method === 'GET' && url.pathname === '/api/version') {
      return json(res, 200, { build: BUILD_ID, pid: process.pid, root: ROOT });
    }
    if (req.method === 'GET' && url.pathname === '/api/fs') return handleFs(req, res, url);
    // 开发专用页面：只有拿着本次启动的令牌才给。
    // uicheck.mjs 从 logs/.dev-token 读，别的网页读不到（跨源读文件不现实，
    // 而且令牌每次启动都换）。
    if (req.method === 'GET' && url.pathname === '/api/dev/uicheck') {
      const t = url.searchParams.get('t') || '';
      let ok = false;
      try {
        const a = Buffer.from(t), b = Buffer.from(DEV_TOKEN);
        ok = a.length === b.length && crypto.timingSafeEqual(a, b);
      } catch { ok = false; }
      if (!ok) {
        logLine('warn', '有人拿着错误的令牌要开发页', { from: req.headers.origin || req.headers.referer || null });
        return json(res, 403, { error: '需要本次启动的开发令牌', where: 'logs/.dev-token' });
      }
      const f = path.join(WEB, '_uicheck.html');
      if (!fs.existsSync(f)) return json(res, 404, { error: 'not found' });
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', [MARKER]: MARKER_VALUE });
      if (req.method === 'HEAD') return res.end();
      return fs.createReadStream(f).pipe(res);
    }
    if (req.method === 'GET' && url.pathname === '/api/key') return json(res, 200, keyStatusAll());
    if (req.method === 'POST' && url.pathname === '/api/key') return await handleKeySave(req, res);
    if (req.method === 'POST' && url.pathname === '/api/key/test') return await handleKeyTest(req, res);
    if (req.method === 'POST' && url.pathname === '/api/profile') return await handleProfile(req, res);
    if (req.method === 'POST' && url.pathname === '/api/checkup') return await handleCheckup(req, res);
    if (req.method === 'POST' && url.pathname === '/api/redteam') return await handleRedteam(req, res);
    if (req.method === 'POST' && url.pathname === '/api/reliability') return await handleReliability(req, res);
    if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname === '/api/report') return handleReport(req, res, url);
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

// 端口被占时，问两句：
//   1) 那个占端口的是不是我这个工具？
//   2) 是不是**这一份**代码？
// 三种结果，处置各不相同：
//   是别的程序   → 明说端口被谁占了，否则用户会一直点、一直失败、不知道为什么。
//   是本工具的旧副本 → 必须报警。它不崩、不报错，只是**页面看起来是对的**，
//                      而看到的是一份没有当前改动的代码 —— 这类"静默过期"最难查。
//   完全是这一份 → 什么都不用做，直接把浏览器指向它。再起一个只会报错。
async function probeExisting() {
  try {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 1500);

    // 先问版本。老实例没有这个接口 —— 那本身就是"不是这一份"的铁证，
    // 不需要再猜它是哪个年代的。
    let build = null, root = null;
    try {
      const vr = await fetch(`http://127.0.0.1:${activePort}/api/version`, { signal: ac.signal });
      if (vr.ok) {
        const vb = await vr.json().catch(() => null);
        if (vb && typeof vb.build === 'string') { build = vb.build; root = vb.root; }
      }
    } catch { /* 下面统一按 /api/runs 再判一次 */ }

    const r = await fetch(`http://127.0.0.1:${activePort}/api/runs`, { signal: ac.signal });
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
    return {
      mine: true,
      runs: body?.runs?.length ?? 0,
      build,
      root,
      sameBuild: build === BUILD_ID,
    };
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
  const url = `http://127.0.0.1:${activePort}`;

  if (probe.mine && probe.sameBuild) {
    logLine('warn', `端口 ${activePort} 已被本工具的另一个实例占用，直接用那个`, { runs: probe.runs, build: probe.build });
    console.log(`\n  已经有一个在跑了（${probe.runs} 条历史记录）`);
    console.log(`  ${url}\n`);
    console.log('  不用开第二个，直接用上面这个地址。');
    console.log('  想重启就先把它关掉：任务管理器里结束 node.exe，或关掉那个黑窗口。\n');
    if (process.argv.includes('--open')) openBrowser(url);
    process.exit(0);
  }

  // 是本工具，但不是这一份代码。
  //
  // 最典型的来源：桌面安装版（Electron）常驻，它一发现自己的服务没了就重启，
  // 于是 7788 一直是打包那一刻的代码。那种情况下"直接用那个"最坏 ——
  // 它跑得起来、页面长得也对、一个错都不报，只是里面没有当前目录的改动。
  // 用户没有任何线索能发现，最后会得出"我改了没用"或者"这功能就这样"。
  //
  // 处置：让开，换下一个端口，然后把两个 build 都摆出来。
  if (probe.mine) {
    const theirs = probe.build || '问不到 build（那一份太老，没有 /api/version）';
    if (fallbackUsed < FALLBACK_MAX) {
      fallbackUsed += 1;
      const next = PORT + fallbackUsed;
      logLine('warn', `端口 ${activePort} 上是另一份代码，改用 ${next}`, {
        theirs, ours: BUILD_ID, root: probe.root,
      });
      console.log(`\n  ! ${activePort} 上跑的是另一份代码，不是这个目录的。`);
      console.log(`      它　：${theirs}${probe.root ? `  (${probe.root})` : ''}`);
      console.log(`      这里：${BUILD_ID}  (${ROOT})`);
      console.log(`    它里面没有当前改动 —— 打开它只会让人以为改动没生效，而且全程不报错。`);
      console.log(`    所以让开，改用 ${next}。\n`);
      activePort = next;
      server.listen(activePort, '127.0.0.1');
      return;
    }
    logLine('error', `连试 ${FALLBACK_MAX} 个端口都被别的副本占着`, { from: PORT, to: activePort, theirs });
    console.log(`\n  从 ${PORT} 往后的 ${FALLBACK_MAX} 个端口都被别的副本占着，起不来。`);
    console.log(`  指定一个空闲端口：set PORT=7801 && node bin/server.mjs\n`);
    process.exit(1);
  }

  logLine('error', `端口 ${activePort} 被别的程序占用`, { detail: probe.error || `HTTP ${probe.status}` });
  console.log(`\n  端口 ${activePort} 被别的程序占用了，起不来。`);
  console.log(`  换一个端口：set PORT=7799 && node bin/server.mjs\n`);
  process.exit(1);
});

// 用 'listening' 事件而不是 listen 的回调：
// 端口被"另一份代码"占着时要退让重听，回调形式只能挂一次，第二次监听就什么都不打了。
function onListening() {
  const url = `http://127.0.0.1:${activePort}`;

  // 先看上次是怎么没的，再记这次的启动 —— 顺序反了就把上一次的痕迹盖掉了。
  const prev = inspectLastSession();

  logLine('info', `服务已启动 ${url}`, {
    pid: process.pid,
    portSource: process.env.PORT ? 'env' : (fallbackUsed ? 'fallback' : 'default'),
  });
  console.log(`\n  希孚之翼 已启动`);
  console.log(`  ${url}`);
  // 端口来源要说出来。
  // 现场：环境里有个残留的 PORT=7799，于是启动出来的是 7799，
  // 而打印的地址只有端口——两个实例各在 7788 / 7799，人完全看不出为什么。
  // 端口不是默认值时，必须交代它是从哪来的。
  if (process.env.PORT) {
    console.log(`  ! 端口来自环境变量 PORT=${process.env.PORT}（不是默认的 7788）`);
  } else if (fallbackUsed) {
    console.log(`  ! 默认的 ${PORT} 上跑着另一份代码，自动让到了 ${activePort}`);
    console.log('    两份代码的页面长得一样，别拿那个当这个用。');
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
    console.log('  凭证     已读到');
  } else {
    console.log('  凭证     没读到 —— 「顺带跑完整链路」（真实模式）会失败，①②③ 不受影响。');
    console.log('           页面右上角「填 API key」填一次就写进 ~/.xifu/keys.json；');
    console.log('           也可以写在 ~/.dsh/.credentials.yaml，或设环境变量 DEEPSEEK_API_KEY。');
  }

  // 引擎副本是不是最新的。
  // 副本落后不会报错、不会崩，只会让结论基于旧规则 —— 这种失败最难发现。
  reportEngineFreshness((s) => console.log(s));

  // 把版本指纹打出来。
  // 它唯一的用途是"和端口上那个比一比"：两个窗口各开一份代码时，
  // 光看地址是分不出来的，看这 12 位才能一眼确定自己打开的是哪一份。
  console.log(`  build    ${BUILD_ID}  (${ROOT})`);
  console.log('');

  // 双击入口用：--open 才会自动拉起浏览器。
  // 默认不拉，是为了让 CLI / 自测 / 多开时不被弹窗打断。
  if (process.argv.includes('--open')) openBrowser(url);
}

server.on('listening', onListening);
server.listen(activePort, '127.0.0.1');

// ---------- 不许静默死 ----------
// 这个服务被杀过一次，stderr 全空，事后完全无法判断死因。
// 现在：异常一律落盘 + 打到控制台，并且**不退出** ——
// 一个请求出错不该让整个工具下线。
//
// 对端先走了（浏览器关页面、下游管道被关掉）会抛 EPIPE，那不是服务的故障，
// 混在 error 里会把真故障稀释掉。单独归一类 noise：照记，但靠 logLine 的折叠压量，
// 措辞直说"不用管"。（NOISE_CODES / errCode 在 lib/boundary.mjs，和自测同一份）
process.on('uncaughtException', (e) => {
  const code = errCode(e);
  const brief = { code: code || undefined, stack: (e.stack || '').split('\n').slice(0, 3) };
  if (NOISE_CODES.has(code)) {
    logLine('noise', `对端已经关了，往它写不进去（${code}）—— 不是故障，不用管`, brief);
    return;
  }
  logLine('error', `未捕获异常（服务继续运行）：${e.message}`, brief);
});
process.on('unhandledRejection', (r) => {
  const msg = r instanceof Error ? r.message : String(r);
  const code = errCode(r);
  if (NOISE_CODES.has(code)) {
    logLine('noise', `对端已经关了，往它写不进去（${code}）—— 不是故障，不用管`, { code });
    return;
  }
  logLine('error', `未处理的 Promise 拒绝（服务继续运行）：${msg}`, { code: code || undefined });
});
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => {
    logLine('warn', `收到 ${sig}，服务退出`, { pid: process.pid });
    process.exit(0);
  });
}
