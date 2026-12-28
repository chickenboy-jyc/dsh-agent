// 调 dsh（DeepSeek Harness）的 headless 模式，把 NDJSON 事件流转成结构化结果。
//
// 用 `dsh headless --json "<task>"`：
//   它是 harness 的官方一次性执行入口，跑完就退，不驻留、不累积上下文。
//   这正是"主干固定"需要的形态 —— 每次调用都是干净的。
//
// 关键点：**模型调用本身也要过两层校验**。
// 返回空文本、返回非 JSON、超时 —— 都不能往下游走。

import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';

const IS_WIN = process.platform === 'win32';

// 超时要把整棵进程树杀掉，不只是外壳。
//
// Windows 上 child.kill() 只终止直接子进程。harness 是 Electron，
// 它自己会 spawn 一堆 helper（renderer / gpu / utility）—— 超时后这些孙进程
// 继续活着，占着内存和单实例锁。下一次启动就撞 exit=5，
// 报出来是"HARNESS_BUSY"，而真正的原因在上一次没杀干净。
// 这条不是洁癖：孤儿进程会让"等一会儿再试"变成"永远试不了"。
function killTree(child) {
  if (IS_WIN && child.pid) {
    try {
      execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', timeout: 10_000 });
      return;
    } catch { /* 杀不掉就退回普通 kill，至少别卡住 */ }
  }
  try { child.kill(); } catch { /* 已经退了，不算错 */ }
}

// 解析 dsh 的调用方式。
// 不能走 .cmd：安装路径含空格（"DeepSeek Harness"），cmd 会把它切断；
// 也不能直接用 node 跑 cli.js：它被包在 app.asar 里，只有 Electron 能读。
// 所以直接调 exe，参数由系统处理引用 —— 这是唯一稳的路径。
//
// 查找顺序：DSH_ROOT 显式指定 > 平台默认安装位置。
// 不把本地路径写死：写死了别人 clone 下来第一步就卡住，
// 而且报错会像"模型不听话"，不像"你没装 harness"。
export function resolveDshCandidates() {
  const out = [];
  if (process.env.DSH_ROOT) out.push(process.env.DSH_ROOT);

  const home = os.homedir();
  if (process.platform === 'win32') {
    out.push(
      `${home}/AppData/Local/Programs/DeepSeek Harness`,
      'C:/Program Files/DeepSeek Harness',
    );
  } else if (process.platform === 'darwin') {
    out.push(
      '/Applications/DeepSeek Harness.app/Contents',
      `${home}/Applications/DeepSeek Harness.app/Contents`,
    );
  } else {
    out.push('/opt/DeepSeek Harness', `${home}/.local/share/DeepSeek Harness`);
  }
  return out.filter(Boolean);
}

export function resolveDsh() {
  for (const root of resolveDshCandidates()) {
    const exe = `${root}/DeepSeek Harness.exe`;
    // cli.js 必须用绝对路径：Electron 会按 cwd 解析相对路径，报 MODULE_NOT_FOUND。
    const cli = `${root}/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js`;
    if (fs.existsSync(exe)) return { exe, cli, root };
  }
  return null;
}

// 找不到 harness 时，报错必须指向"装没装"，不能混进"模型有没有按我想的用工具"。
export function describeMissingDsh() {
  return [
    '没找到 DeepSeek Harness。',
    `已查找过的位置：${resolveDshCandidates().join(' / ') || '（无）'}`,
    '处理方式：设环境变量 DSH_ROOT 指向安装目录，或先装 harness。',
    '注意：这一步失败不是模型的问题，换 key、改 prompt 都不会好。',
  ].join('\n');
}

// key 从哪儿来。写在「会被人看见的地方」时只能说来源，不能回显 key 本身。
// 顺序：环境变量 → 首页填的那份（~/.xifu/keys.json）→ dsh 桌面版留下的凭证文件。
//
// 2026-12-18 加中间这一层：首页右上角加了「填 API key」，写进 ~/.xifu/keys.json
// （和红队共用同一份文件）。五阶段用的就是这个 readApiKey ——
// 填完这里读不到的话，用户填了等于没填，而且会以为是 key 不对。
const XIFU_KEYS = () => `${os.homedir()}/.xifu/keys.json`;
const DSH_CREDS = () => `${os.homedir()}/.dsh/.credentials.yaml`;

// 占位符不算 key（和 redteam/providers.mjs 的 cleanKey 同一个口径；不互相 import 免得成环）
function usableKey(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!s || s.startsWith('-') || /[<>]/.test(s)) return null;
  if (/^(填|填这里|在此填|你的.*|your.*|sk-?x+$|x+$|\.\.\.|…|todo|待填.*|待补.*)$/i.test(s)) return null;
  return s;
}

export function readApiKey() {
  if (process.env.DEEPSEEK_API_KEY) return process.env.DEEPSEEK_API_KEY;
  try {
    const j = JSON.parse(fs.readFileSync(XIFU_KEYS(), 'utf8'));
    const v = usableKey(j && (j.DEEPSEEK_API_KEY || (j.keys && j.keys.DEEPSEEK_API_KEY)));
    if (v) return v;
  } catch { /* 文件不存在 / 坏 JSON：不是错，接着看下一个来源 */ }
  try {
    return parseDshCredsKey(fs.readFileSync(DSH_CREDS(), 'utf8'));
  } catch { return null; }
}

// 2026-12-27 修：从 ~/.dsh/.credentials.yaml 里取 DEEPSEEK_API_KEY。
// 老写法 /DEEPSEEK_API_KEY:[ \t]*([^\s]+)/ 只在「一行一个字段」时成立；桌面版写的是 YAML flow 映射：
//   refs: { DEEPSEEK_API_KEY: sk-xxxx, DOUYA_GW_KEY: ..., DOUYA_LLM_KEY: "..." }
// 逗号不是空白字符，于是抓到的是 "sk-xxxx,"（36 位，尾巴多一个逗号），
// 发出去变成 Authorization: Bearer sk-xxxx, → DeepSeek 401 Authentication Fails。
// 客户看到的现象就是「文件里明明有码，却说你没 key / key 不对」。
// 现在按 YAML 三种写法收：双引号串 / 单引号串 / 裸 token（遇空白、逗号、} 、] 停）。
export function parseDshCredsKey(y) {
  if (typeof y !== 'string') return null;
  const m = y.match(/DEEPSEEK_API_KEY:[ \t]*("[^"\r\n]*"|'[^'\r\n]*'|[^\s,}\]]+)/);
  if (!m) return null;
  let raw = m[1];
  if (raw.length >= 2 && ((raw[0] === '"' && raw.endsWith('"')) || (raw[0] === "'" && raw.endsWith("'")))) raw = raw.slice(1, -1);
  return usableKey(raw);
}

// 给页面用的状态：填没填、来自哪、后四位是什么（**绝不返回完整 key**）。
// 页面顶栏那个「API key 已填/未填」和弹层里的「当前生效的是哪份」都靠它。
export function apiKeyStatus() {
  const key = readApiKey();
  let source = null;
  if (key) {
    if (process.env.DEEPSEEK_API_KEY === key) source = '环境变量 DEEPSEEK_API_KEY';
    else {
      // 两份可能都有：说清生效的是哪一份（readApiKey 先读 ~/.xifu/keys.json）
      let fromXifu = null;
      try {
        const j = JSON.parse(fs.readFileSync(XIFU_KEYS(), 'utf8'));
        fromXifu = usableKey(j && (j.DEEPSEEK_API_KEY || (j.keys && j.keys.DEEPSEEK_API_KEY)));
      } catch { /* 读不到就是没这份 */ }
      source = fromXifu === key ? '~/.xifu/keys.json' : '~/.dsh/.credentials.yaml';
    }
  }
  const masked = key ? (key.length > 8 ? `${key.slice(0, 3)}…${key.slice(-4)}` : '已填（只有 8 位以内，可能复制不全）') : '';
  return {
    present: !!key,
    source,
    masked,
    // 首页填的写到哪：固定用户目录，不写程序目录（安装后的目录往往没写权限）
    file: '~/.xifu/keys.json',
    // 五阶段还差这一样：本机得装了 DeepSeek Harness
    harness: !!resolveDsh(),
  };
}

// 跑一次 headless，返回 { text, events, usage, sessionId, ok, error }
//
// ⚠ 这里必须串行，不是一个可选的优化。
// harness 是 Electron 单实例的：两个 headless 同时起来，第二个会在几十毫秒内退出，
// stderr 一片空白，报出来是 NO_FINAL_EVENT —— 而那个错误长得像"通道故障"，
// 会把人引去换 key、查网络。实际踩过两次：一次是页面上连点两次，
// 一次是两个会话同时做体检。两次的第一反应都是"key 是不是过期了"。
//
// 这是这台机器最不该犯的错：**给出一个错误的修法**。
// 所以闸门放在驱动层，而不是放在某个调用方 —— 手脚不稳，换谁扶着都没用。
//
// 选择排队而不是拒绝：用户点第二次的时候要的是结果，不是一句"忙"。
let dshChain = Promise.resolve();

export function runDsh(task, opts = {}) {
  const go = () => runDshOnce(task, opts);
  const next = dshChain.then(go, go);
  // 链上只留"翻篇"，不留拒绝 —— 否则一次失败会把后面所有调用一起带死。
  dshChain = next.then(() => {}, () => {});
  return next;
}

async function runDshOnce(task, opts = {}) {
  const resolved = resolveDsh();
  const timeoutMs = opts.timeoutMs ?? 180_000;
  if (!resolved) {
    return Promise.resolve({ ok: false, error: 'DSH_NOT_FOUND', text: '', events: [], usage: { prompt: 0, completion: 0, cacheRead: 0 }, detail: describeMissingDsh() });
  }
  if (opts.dryRun) {
    return Promise.resolve({ ok: false, error: 'DRY_RUN', text: '', events: [], usage: { prompt: 0, completion: 0, cacheRead: 0 } });
  }

  const key = readApiKey();
  const env = { ...process.env };
  if (key) env.DEEPSEEK_API_KEY = key;

  const cliArgs = [
    '--expose-internals',
    resolved.cli,
    'headless', '--json', '--approval-policy', 'never', task,
  ];

  return new Promise((resolve) => {
    // 直接调 exe，不经 shell。安装路径含空格，走 shell 会被切断。
    //
    // spawn 有两种失败方式，必须都兜住：
    //   1. 同步 throw（UNKNOWN / EINVAL：目标不是可执行文件、类型不对）
    //   2. 异步 'error' 事件（ENOENT：文件不存在）
    // 只写 child.on('error') 的话，第 1 种会直接把异常抛穿 runDsh，
    // 绕过整个归因 —— 上层看到的是"跑不起来"，trace 里一个字都没有。
    // 一个专门抓静默失败的工具，自己的失败路径不能是静默的。
    let child;
    try {
      child = spawn(resolved.exe, cliArgs, {
        cwd: opts.cwd || process.cwd(),
        env,
        windowsHide: true,
      });
    } catch (e) {
      return resolve({
        ok: false, error: 'SPAWN_FAIL', text: '', events: [],
        usage: { prompt: 0, completion: 0, cacheRead: 0 },
        detail: `进程起不来（${e.code || 'UNKNOWN'}）：${e.message}`,
        diag: { spawned: false, reason: e.code || 'UNKNOWN' },
      });
    }

    let out = '', err = '';
    let killed = false;
    const timer = setTimeout(() => { killed = true; killTree(child); }, timeoutMs);

    child.stdout.on('data', d => { out += d.toString(); });
    child.stderr.on('data', d => { err += d.toString(); });

    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (killed) {
        return resolve({ ok: false, error: 'TIMEOUT', code: 'ETIMEDOUT', text: '', events: [], usage: { prompt: 0, completion: 0, cacheRead: 0 } });
      }

      const events = [];
      for (const line of out.split('\n')) {
        const s = line.trim();
        if (!s.startsWith('{')) continue;
        try { events.push(JSON.parse(s)); } catch { /* 非 JSON 行忽略 */ }
      }

      const finalEv = events.find(e => e.type === 'final');
      // dsh 在 status/step_end 事件里报 usage，字段名是 inputTokens / outputTokens
      // （不是 OpenAI 的 prompt_tokens / completion_tokens）。
      // 一开始只认后两个，导致 token 统计永远是 0 —— 而"token 狂涨"正是要盯的东西，
      // 统计口径错了等于没统计。
      const usageEv = events.map(e => e.usage).filter(Boolean);
      const usage = usageEv.reduce((a, u) => ({
        prompt: a.prompt + (u.inputTokens || u.prompt_tokens || u.promptTokens || 0),
        completion: a.completion + (u.outputTokens || u.completion_tokens || u.completionTokens || 0),
        cacheRead: a.cacheRead + (u.cacheReadTokens || 0),
      }), { prompt: 0, completion: 0, cacheRead: 0 });

      if (!finalEv) {
        // 光有 exitCode 还不够判断。
        // 同一句 NO_FINAL_EVENT，背后至少三种完全不同的病：
        //   0 个事件 + 84ms + stderr 空   → 进程起来就没了（被杀 / 环境坏 / 拒绝启动）
        //   有 status 事件 + 几十秒       → 跑到一半断流
        //   立刻返回 + stderr 里有 401    → 认证问题，stderrTail 是唯一线索
        // 所以这里把"收到几个事件、断在哪个事件"一起记下来，
        // 让上层报出来的那句话本身就能指向一种病，而不是逼人回去猜。
        const kinds = events.map(e => e.type || e.kind).filter(Boolean);
        const diag = {
          exitCode: code, signal,
          eventCount: events.length,
          firstEvents: kinds.slice(0, 4),
          lastEvent: kinds.length ? kinds[kinds.length - 1] : null,
          argv: cliArgs.slice(0, 3),
        };
        // exit=5 到底是谁的错？
        //
        // 一开始我认定它是 Electron 单实例锁，还写了"等那边跑完再试"。后来同一天实测：
        //   · 命令行直调 harness      → 正常，5.4s / 13~18 个事件
        //   · 同一个 node 进程连调两次 → 两次都正常
        //   · 经服务调（服务跑在受限环境里）→ 每次 30~60ms 就 exit=5，0 事件，stderr 空，
        //     连 harness 自己的 debug.log 都一个字节没写（说明 Electron 根本没启动起来）
        //   · 把服务换个方式启动（不受限）→ 同一个请求立刻正常
        // 也就是说 exit=5 至少有两种来源：**锁** 和 **进程被环境挡住**。
        // 而"tasklist 里一个 harness 都没有"时，锁这个解释根本不成立。
        //
        // 所以这里只做一件事：把两条可能都摆出来，并给出能自己判断的那一步。
        // 不写"等它跑完"这种会把人带到错误方向的话 —— 猜错原因的代价比不给原因更贵。
        const errText = (err || '').toLowerCase();
        const looksLikeLock = /single.?instance|another instance|already running|singleton/i.test(errText);
        const busy = code === 5 && (looksLikeLock || !errText.trim());
        const hint = busy
          ? 'harness 退出码 5 且没有任何输出：可能是另一个实例占着单实例锁，'
            + '也可能是这次启动被环境挡住了（沙箱 / 杀软 / 权限）。'
            + '先确认没有别的 DeepSeek Harness 在跑；如果确实没有，那就不是锁的问题 —— '
            + '换个终端再起一次服务试试。跟 key 无关'
          : code === 5
            // exit=5 但 stderr 里有别的内容：不是锁。这时必须把原文给出来，
            // 否则又会被人当成"等一下再试"。
            ? `harness 退出码 5，但 stderr 里不是单实例锁的特征：${(err || '').trim().slice(-300) || '（stderr 为空）'}`
            : events.length === 0
              ? 'harness 一个事件都没输出（进程起来就退了：被强杀、环境坏了，或 dsh 自己拒绝启动）'
              : `harness 跑到「${diag.lastEvent}」就断了，没有产出 final`;
        return resolve({
          ok: false, error: busy ? 'HARNESS_BUSY' : 'NO_FINAL_EVENT', text: '', events, usage,
          detail: hint,
          diag,
          // 出口只留一个 stderrTail。
          // 原来这个对象里出现了两个同名键（一个在 diag 后面、一个在最后），
          // 后一个把前一个覆盖掉 —— 于是"把 stderr 带出去"这件事被自己刚写的下一行废掉了。
          // 这种错不会报错，只会让人以为线索一直在、只是没用。
          stderrTail: (err || '').split('\n')
            .filter(l => l.trim() && !/crashpad|registration_protocol/i.test(l))
            .slice(-4).join(' | ') || null,
          // 退出码和信号必须记下来。
          // 现场：同样的调用，命令行成功、经服务 84ms 就退出且 stderr 一片空白 ——
          // 没有 exit code 的时候，"进程根本没跑起来"和"跑起来但没说话"分不开，
          // 只能在两处之间反复猜。
          exitCode: code, signal,
          stdoutHead: out.slice(0, 400),
        });
      }
      if (finalEv.reason?.kind === 'error') {
        const e = finalEv.reason.error || {};
        return resolve({
          ok: false, error: e.code || 'MODEL_ERROR', text: finalEv.text || '',
          events, usage, detail: e.message,
        });
      }
      return resolve({
        ok: true, text: finalEv.text || '',
        sessionId: finalEv.sessionId, events, usage,
      });
    });

    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ ok: false, error: 'SPAWN_FAIL', text: '', events: [], usage: { prompt: 0, completion: 0, cacheRead: 0 }, detail: e.message });
    });
  });
}

// 让模型输出 JSON，并且**要求它必须能被解析**。
// 解析失败就是出参校验不过 —— 不许把一段"看起来像 JSON 的散文"往下游送。
export async function askJson(task, opts = {}) {
  const attempts = opts.attempts ?? 2;
  let last = null;

  for (let i = 1; i <= attempts; i++) {
    const r = await runDsh(task, opts);
    if (!r.ok) {
      // HARNESS_BUSY 等一会儿再重试，别 0 毫秒立刻重来。
      //
      // 这一条只对"锁刚释放、还没被系统收干净"那种瞬时状态有用。
      // 实测在这台机器上 exit=5 会连续发生（有一次两次都失败），等待并不总能救 ——
      // 所以它是降低概率，不是修好。真正判明原因还是靠 hint 里那两条。
      if (r.error === 'HARNESS_BUSY' && i < attempts) {
        const waitMs = 1500 * i;   // 1.5s → 3s
        await new Promise(res => setTimeout(res, waitMs));
      }
      // 把 harness 的真实原因带出来（401 / 缺 key / 崩溃栈尾 / 退出码）。
      // 不带的话上层只能看到 NO_FINAL_EVENT，会被误归成"规划跑偏"，
      // 而真正的修法是换 key —— 这两件事差了一整个下午。
      const why = [
        r.detail,
        r.exitCode !== undefined && r.exitCode !== null ? `exit=${r.exitCode}` : '',
        r.signal ? `signal=${r.signal}` : '',
        r.diag ? `事件 ${r.diag.eventCount} 个，首个 ${JSON.stringify(r.diag.firstEvents)}` : '',
        r.stderrTail,
        r.stdoutHead,
      ].filter(Boolean).join(' | ');
      last = {
        ok: false, kind: 'malformed', code: r.error,
        detail: why || `harness 未产出 final 事件（${r.error}）`,
        usage: r.usage,
      };
      continue;
    }

    if (!r.text.trim()) {
      last = { ok: false, kind: 'empty', code: 'EMPTY_TEXT', detail: '模型返回空文本', usage: r.usage };
      continue;
    }

    const parsed = extractJson(r.text);
    if (!parsed.ok) {
      last = { ok: false, kind: 'malformed', code: 'BAD_JSON', detail: parsed.detail, raw: r.text.slice(0, 300), usage: r.usage };
      continue;
    }
    return { ok: true, data: parsed.data, raw: r.text, usage: r.usage, attempt: i };
  }
  return last || { ok: false, kind: 'malformed', code: 'UNKNOWN' };
}

// 从模型输出里抠 JSON：允许 ```json 包裹、允许前后有废话
export function extractJson(text) {
  let s = String(text).trim();
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) s = fence[1].trim();

  const tries = [s];
  const firstBrace = s.indexOf('{');
  const firstBracket = s.indexOf('[');
  const start = [firstBrace, firstBracket].filter(i => i >= 0).sort((a, b) => a - b)[0];
  if (start !== undefined && start > 0) tries.push(s.slice(start));
  const lastBrace = s.lastIndexOf('}');
  const lastBracket = s.lastIndexOf(']');
  const end = Math.max(lastBrace, lastBracket);
  if (start !== undefined && end > start) tries.push(s.slice(start, end + 1));

  for (const t of tries) {
    // 解析失败就试下一个候选；全部试完会返回下面的 ok:false —— 失败有去处，不是静默
    try { return { ok: true, data: JSON.parse(t) }; } catch { /* 试下一个 */ }
  }
  return { ok: false, detail: `无法解析为 JSON，前 120 字：${s.slice(0, 120)}` };
}
