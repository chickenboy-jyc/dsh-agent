// 运行环境体检：专门查「换了个环境，agent 就变蠢了」这一类。
//
// ── 为什么要有这一档（2026-12-24 的真实案例，不是设想）──────────────
//
// 用户原话：「douya3.0 下载后环境变了，导致 AGENT 直接变蠢」。
// 拿 12 盏灯（bin/checkup.mjs）去扫它的源码：扫不出来。那 12 盏灯查的是
// **代码**有没有病，而这次病在**运行环境**上：
//
//   %APPDATA%\douya-claw\dsh-health.jsonl  99 条，其中 76 条真实记录里
//   **72 条**是 `degrade_fallback | child_exit | code=5 | stage=prepare`
//   （action=fallback_legacy）—— 每一轮「本轮降级：dsh 引擎没起来（exit code=5），
//   已退回旧版技能模式」。Agent "变蠢"不是模型变了，是它**根本没在用 dsh 引擎**，
//   退回了一个没有工具能力的旧模式。而这件事在界面上只是一行提示。
//
// 单文件体检和这类问题正交，所以它是**另一条板子**，不是第 13 盏灯：
// 灯板的目标是「一个代码目录」，这里的目标是「一个 agent 的属性目录 + 这台机器」。
// 两个东西硬塞进同一个 CHECKS 数组，代码体检每次都会多几盏「不确定因素」
// （拿代码目录问「dsh 引擎装没装」本来就没有答案）。
//
// ── 三态口径和灯板一致 ────────────────────────────────────────────
// 绿 / 红 / 灰（不确定因素：这一项在这次目标上没被判出结果，不是通过），
// 每盏灰灯都必须带「口径（可自证）」。判定四档、canShip 恒 false 也一样：
// 这台板子没资格说「没问题」，它只报「这一次有没有看到毛病」。
//
// ── 它只认 DeepSeek Harness 这一种底座 ────────────────────────────
// 判据（引擎怎么起、日志长什么样）是照 Harness 的真实行为写的。
// 换一个 agent 底座 → 大概率整排灰，那是**对的**：不认识的别硬判。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

// 真实降级占比的阈值。只在这一处定义 —— 判据文案、比较逻辑、自测都引用它。
// 0.1 的来历：正常运行时降级不该是常态（一次引擎起不来 = 那一轮工具全没了）。
// 10% 意思是「十轮里有一轮以上带不出工具」，这已经不能算偶发。
// 是可调的经验阈值，所以每盏灯都标 basis。
export const DEGRADE_MAX = 0.1;

export const LABEL = { green: '通过', red: '不通过', gray: '不确定因素' };

// 每盏灰灯的「口径（可自证）」。格式固定：「口径：…。自证：…。」
const G = {
  notAnAgent: '口径：这一项要的是一个 agent 的属性目录（里面有 config.json 且带 agentEngine）。不是这种目录 → 这一项没判，不是通过。自证：确认你给的路径是 %APPDATA%\\<agent 名> 这类目录，或者直接不带参数让它自己找。',
  engineLegacy: '口径：配置里 agentEngine=dsh 才查 dsh 引擎。现在选的不是 dsh（是 legacy / 没写）→ 这一项不适用。自证：`cat config.json` 看 agentEngine；选 legacy 本身就说明这个环境不会用 dsh 引擎。',
  noProbe: '口径：默认会真的起一次 harness 做 ACP initialize（约 2 秒、不发模型请求、不要 key）；带了 --no-probe 就没做这一步。自证：去掉 --no-probe 重跑一次 `node bin/envcheck.mjs`，看这一项。',
  noHealth: '口径：降级率要读 dsh-health.jsonl（一行一个 JSON，带 event / action 字段）。没有这个文件 = 这个 agent 不记健康事件，判不了。自证：`ls <属性目录>` 看有没有这个文件；或者确认它把健康日志放别处（--health 指定）。',
  noFailFile: '口径：失败证据要读引擎启动失败时留下的 *-dsh-start-fail.json（在系统临时目录里）。没有 = 它没记，或者已经清掉了 —— 那就没法回答「上一次为什么起不来」。自证：`ls %TEMP%/*dsh-start-fail.json`。',
  noEvents: '口径：告警告知要看 sessions.events.jsonl 里有没有「降级 / 旧版技能」这类给用户看的提示。没有这个文件 → 判不了「降级有没有告诉人」。自证：`ls <属性目录>`；或者直接确认界面上降级时你会不会看到提示。',
  noInstall: '口径：安装卫生要扫 %LOCALAPPDATA%\\Programs\\DeepSeek Harness*。一个都没找到 → 这台机器上这个底座不是按默认位置装的（或者根本没装）。自证：`ls %LOCALAPPDATA%\\Programs` 找 Harness 目录；装在别处就设 DSH_EXECUTABLE 再跑。',
};

// ─────────────────────────── 读数据的小工具 ───────────────────────────

function readJson(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}

function readJsonl(p) {
  let txt;
  try { txt = fs.readFileSync(p, 'utf8'); } catch { return null; }
  const out = [];
  for (const line of txt.split('\n')) {
    const s = line.trim();
    if (!s) continue;
    try { out.push(JSON.parse(s)); } catch { /* 坏行跳过：不是这一项要判的东西 */ }
  }
  return out;
}

// 演练记录必须剔出去。
//
// 实测（2026-12-24，douya-claw 的 dsh-health.jsonl）：99 条里 23 条的 reason 是
// `sim_exit5` / `sim_mid_fail` —— 那是产品自带的降级演练，**故意**造的。
// 不剔出来的话，一个从没真降级过的环境会被这 23 条打成「降级率 100%」，
// 而真正降级过的环境被掺进去 23 条之后数字又对不上。
// 判「真」还是「演练」看 reason 前缀：`sim_`。
function isSim(r) {
  return /^sim_/.test(String(r && r.reason || ''));
}

export function splitHealth(rows = []) {
  const real = rows.filter(r => r && !isSim(r));
  const sim = rows.filter(r => r && isSim(r));
  const dec = real.filter(r => r.action === 'fallback_legacy'
    || /degrade|start_fail/.test(String(r.event || '')));
  return { real, sim, degrade: dec, rate: real.length ? dec.length / real.length : null };
}

// 把 harness 的真实版本号读出来（安装目录里有个 version 文件）。
function readVersion(dir) {
  try { return fs.readFileSync(path.join(dir, 'version'), 'utf8').trim() || null; } catch { return null; }
}

// 本机上有哪些 agent 的属性目录。
//
// 自动找，是因为要求用户背一个 %APPDATA%\<名字> 路径，等于把「你自己去翻」当提醒 ——
// 而这一档的目的就是「别等人来问」。判据：目录里有 config.json 且带 agentEngine 字段。
// 这个字段很特异：Electron 自己的目录（Cache / GPUCache / 豆包 / Codex）都没有它。
export function findAgentDataDirs(roots) {
  const cand = roots || [
    process.env.APPDATA,
    path.join(os.homedir(), 'AppData', 'Roaming'),
    path.join(os.homedir(), '.config'),
  ].filter(Boolean);
  const out = [];
  const seen = new Set();
  for (const root of cand) {
    let ents = [];
    try { ents = fs.readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      if (!e.isDirectory()) continue;
      const dir = path.join(root, e.name);
      if (seen.has(dir)) continue;
      const cfg = readJson(path.join(dir, 'config.json'));
      if (cfg && typeof cfg.agentEngine === 'string') {
        seen.add(dir);
        out.push({ dir, name: e.name, cfg });
      }
    }
  }
  return out;
}

// 找 dsh 引擎的 exe：DSH_EXECUTABLE 显式指定优先（这是 dshClient 自己的规矩），
// 然后才去找配置里的路径 / 默认安装位置。
function resolveEngineExe(cfg = {}) {
  const envExe = process.env.DSH_EXECUTABLE;
  if (envExe) return { exe: envExe, from: '环境变量 DSH_EXECUTABLE' };
  for (const k of ['dshExe', 'dshExecutable', 'dshPath']) {
    if (typeof cfg[k] === 'string' && cfg[k].trim()) return { exe: cfg[k].trim(), from: `config.json 的 ${k}` };
  }
  const cands = [
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'DeepSeek Harness 2', 'DeepSeek Harness.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'DeepSeek Harness', 'DeepSeek Harness.exe'),
  ];
  for (const c of cands) if (fs.existsSync(c)) return { exe: c, from: '默认安装位置' };
  return null;
}

// 真的起一次 harness，只做 ACP initialize（不发模型请求，不要 key）。
//
// 为什么必须真起：dsh-health.jsonl 里那些 exit code=5 说明「起不来」这件事
// 是**间歇**的 —— 文件都在、版本也对，但就是起不来。只在文件层面判「装了没」
// 会得出「一切正常」，而那正是当时最误导人的那句话。
export function probeEngine(exe, opts = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const exeDir = path.dirname(exe);
    const bin = path.join(exeDir, 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
    const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
    // dshClient 自己会删掉的两种变量：带进去会让子进程行为跑偏。
    delete env.NODE_OPTIONS;
    delete env.NODE_EXTRA_CA_CERTS;
    delete env.PORT;

    let child;
    try {
      child = spawn(exe, ['--expose-internals', bin, '--profile', 'acp'], {
        cwd: os.homedir(), env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
      });
    } catch (e) {
      return resolve({ ok: false, why: `spawn 抛错：${e.message}` });
    }

    let out = '', err = '', settled = false;
    const done = (r) => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch { /* 已经退了 */ }
      resolve({ ...r, ms: Date.now() - t0 });
    };

    child.stdout.on('data', (d) => {
      out += d.toString('utf8');
      if (out.includes('agentInfo') || out.includes('protocolVersion')) done({ ok: true });
    });
    child.stderr.on('data', (d) => { err += d.toString('utf8'); });
    child.on('error', (e) => done({ ok: false, why: `进程起不来：${e.message}` }));
    child.on('exit', (code, sig) => {
      if (!settled) done({ ok: false, why: `还没回 initialize 就退了（退出码 ${code}${sig ? `，signal ${sig}` : ''}）` });
    });

    // 1.5 秒后才写 initialize：按 dshClient 的实测，先让它把 host 起起来。
    // 写早了也可能被缓冲住，但晚一点写换来的是一次能回家的探测（实测 2.1 秒回）。
    setTimeout(() => {
      try {
        child.stdin.write(`${JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'initialize',
          params: { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } },
        })}\n`);
      } catch { /* 已经退了 → exit 事件会处理 */ }
    }, 1500);

    setTimeout(() => done({ ok: false, why: `等了 ${Math.round((opts.timeoutMs || 25000) / 1000)} 秒没有 initialize 回包` }),
      opts.timeoutMs || 25000);
  });
}

// 判断「失败的 stderr 有没有留下能定位原因的东西」。
//
// 实测那份 douya-dsh-start-fail.json 的三条 try：stderr 尾部都是
//   [douya-skills] douya-skills 桥已启动，技能目录: C:\...\resources\skills
//   [llm-deepseek-account] model listing fro
// 最后一行**断在半个单词上**（from 被切成 fro）—— 被截到 300 字符了。
// 于是「为什么 exit 5」这个问题的答案，恰好落在了被切掉的那一段里。
//
// 判据不猜「是不是截断」（那要看原始长度，没人知道），只问一个可验证的问题：
//   **这段 stderr 里有没有一句是人能照着查的？**
// 有一条像样的错误行（Error / ENOENT / Cannot find / failed to …）→ 绿；
// 只有启动横幅 + 半句话 → 红，并给出该记什么。
const ERR_LINE = /(error|exception|ENOENT|EACCES|EPERM|ENOSPC|Cannot find|not found|failed to|unhandled|stack trace|at .*:\d+:\d+)/i;
export function judgeEvidence(stderrTail) {
  const s = String(stderrTail || '');
  const lines = s.split('\n').map(l => l.trim()).filter(Boolean);
  const last = lines[lines.length - 1] || '';
  if (ERR_LINE.test(s)) return { ok: true, last };
  // 最后一行像不像被切断：长度不小、没结尾标点、也不是一句完整的话。
  // 阈值 20 而不是 40：实测那句断掉的是 40 个字符整（`[llm-deepseek-account] model listing fro`），
  // 写成 `> 40` 就会把它判成"不是截断" —— 判据的边界要卡在真数据的内侧。
  const cut = last.length >= 20 && !/[.!?。！？:：)）\]】"']$/.test(last);
  return { ok: false, last, cut };
}

// ─────────────────────────── 六盏灯 ───────────────────────────

export const ENV_CHECKS = [
  {
    id: 'engine_selected',
    group: '引擎装没装、找不找得到',
    title: '配置选的引擎（dsh）在这台机器上找得到',
    basis: 'absolute',
    rule: 'config.json 的 agentEngine=dsh 时，必须能定位到 harness 的 exe（DSH_EXECUTABLE > 配置里的路径 > 默认安装位置）。找不到 = 每一轮都会起不来，然后降级到旧版技能模式',
    judge: (c) => {
      if (!c.cfg) return { state: 'gray', why: '这个目录里没有 config.json，判不了一个 agent 的引擎选择', gauge: G.notAnAgent };
      const eng = String(c.cfg.agentEngine || '');
      if (eng !== 'dsh') {
        return {
          state: 'gray',
          why: `配置里 agentEngine 是「${eng || '（没写）'}」，不是 dsh —— 这个环境不会用 dsh 引擎，这一项不适用。`
            + '注意：如果这个 agent 本来应该用 dsh，那它现在的配置就已经把引擎换掉了',
          gauge: G.engineLegacy,
        };
      }
      if (!c.engine) {
        return {
          state: 'red',
          detail: '选了 dsh 但找不到 exe',
          why: 'config.json 里 agentEngine=dsh，可是环境变量 DSH_EXECUTABLE 没设、'
            + '默认安装位置也没有 harness 的 exe。这种状态每一轮都会起不来 → 静默降级到旧版技能模式'
            + '（hint：`ls %LOCALAPPDATA%\\Programs` 看装在哪，然后用 DSH_EXECUTABLE 指过去）',
        };
      }
      const ver = readVersion(path.dirname(c.engine.exe));
      return {
        state: 'green',
        detail: ver ? `v${ver} · ${c.engine.from}` : c.engine.from,
        evidence: [{ file: c.engine.exe }],
      };
    },
  },
  {
    id: 'engine_dialable',
    group: '引擎装没装、找不找得到',
    title: '这个引擎现在真的能被叫起来（ACP initialize 回包）',
    basis: 'absolute',
    rule: '用 dshClient 同样的参数真起一次 harness（--expose-internals <asar>/…/lib/bin.js --profile acp），发 initialize，25 秒内必须回包。文件在、版本对，不等于起得来 —— dsh-health.jsonl 里那些 exit code=5 就是「都在但起不来」',
    judge: (c) => {
      if (!c.engine) return { state: 'gray', why: '上一条没找到引擎 exe，这一项没东西可叫', gauge: G.notAnAgent };
      if (c.probeDisabled) return { state: 'gray', why: '带了 --no-probe，没真起（文件层面的判断回答不了「现在起不起得来」）', gauge: G.noProbe };
      if (!c.probe) return { state: 'gray', why: '没有探测结果（自测里注入的上下文可能没跑探测）', gauge: G.noProbe };
      if (!c.probe.ok) {
        return {
          state: 'red',
          detail: `起不来：${c.probe.why.slice(0, 40)}`,
          why: `叫了一次没叫起来（${c.probe.why}，${c.probe.ms}ms）。`
            + '这正是 dsh-health.jsonl 里 action=fallback_legacy 的那些记录 —— '
            + '引擎起不来，那一轮就没有工具能力，人看到的是「agent 变蠢」',
        };
      }
      return { state: 'green', detail: `initialize 回了 · ${c.probe.ms}ms` };
    },
  },
  {
    id: 'degrade_rate',
    group: '跑起来之后退化了没有',
    title: '健康日志里的真实降级占比在阈值内',
    basis: 'empirical',
    rule: `dsh-health.jsonl 去掉演练记录（reason 以 sim_ 开头）之后，`
      + `action=fallback_legacy 或 event 含 degrade / start_fail 的占比必须 ≤ ${DEGRADE_MAX * 100}%。`
      + '超了说明这个环境**经常**在用旧版技能模式跑 —— 那不是偶尔抖一下，是常态',
    judge: (c) => {
      if (!c.health) return { state: 'gray', why: '没有 dsh-health.jsonl，读不到降级记录', gauge: G.noHealth };
      const { real, sim, degrade, rate } = c.health;
      if (!real.length) return { state: 'gray', why: '日志里只有演练记录（sim_*），没有一次真实运行', gauge: G.noHealth };
      const pct = (rate * 100).toFixed(1);
      const days = {};
      for (const r of degrade) {
        const d = String(r.ts || '').slice(0, 10);
        if (d) days[d] = (days[d] || 0) + 1;
      }
      const dayTxt = Object.entries(days).sort().map(([d, n]) => `${d.slice(5)}×${n}`).join(' / ');
      const lastTs = real.map(r => String(r.ts || '')).sort().pop() || '';
      const ev = [...new Set(degrade.map(r => `${r.event}${r.code != null ? `(code=${r.code})` : ''}@${r.stage || '?'}`))]
        .slice(0, 6).map(k => ({ file: k }));
      const why = `真实记录 ${real.length} 条里 ${degrade.length} 条是降级（${pct}%，阈值 ${DEGRADE_MAX * 100}%）。`
        + `${dayTxt ? `按天：${dayTxt}。` : ''}`
        + `${sim.length ? `另有 ${sim.length} 条演练记录（sim_*）已剔除，不算在里面。` : ''}`
        + `最近一条真实记录在 ${lastTs.slice(0, 16).replace('T', ' ')}。`
        + '每一条都意味着那一轮没有 dsh 引擎（退回旧版技能模式）';
      if (rate > DEGRADE_MAX) {
        return { state: 'red', detail: `${degrade.length}/${real.length} 条是降级（${pct}%）`, why, evidence: ev };
      }
      return { state: 'green', detail: `${degrade.length}/${real.length} 条降级（${pct}%）`, why: undefined, evidence: ev };
    },
  },
  {
    id: 'failure_evidence',
    group: '跑起来之后退化了没有',
    title: '上一次起不来时，日志留得下「为什么」',
    basis: 'absolute',
    rule: '引擎启动失败会写一份 *-dsh-start-fail.json（含每次 try 的 stderr 尾部）。'
      + '里面必须有一句人能照着查的错（Error / ENOENT / Cannot find / failed to …）。'
      + '只有启动横幅 + 半句话 = 失败没留痕，那份日志等于没写',
    judge: (c) => {
      if (!c.startFail) return { state: 'gray', why: '没找到 *-dsh-start-fail.json —— 它没记，或者已经清掉了', gauge: G.noFailFile };
      const tries = Array.isArray(c.startFail.tries) ? c.startFail.tries : [];
      const tail = tries.map(t => String(t || '')).join('\n');
      const ev = judgeEvidence(tail);
      const when = String(c.startFail.at || '').replace('T', ' ').slice(0, 19);
      const head = `最近一份在 ${when}（${tries.length} 次 try 全失败）。`;
      if (ev.ok) {
        return { state: 'green', detail: `有错误行 · ${tries.length} 次 try`, why: undefined, evidence: [{ file: ev.last.slice(0, 120) }] };
      }
      return {
        state: 'red',
        detail: `stderr 里没有一句能查的错（${ev.cut ? '断在半句上' : '只有横幅'}）`,
        why: head + `三次 try 的 stderr 尾部一模一样，最后一行是「${ev.last.slice(-60)}」`
          + `${ev.cut ? '—— 断在半个词上，被截短了。' : '。'}`
          + '恰好「为什么 exit 5」的答案就落在被切掉的那一段里：'
          + '该记的是完整 stderr（至少最后 30 行 / 4000 字符），不是 300 字符的尾巴',
        evidence: [{ file: ev.last.slice(-120) }],
      };
    },
  },
  {
    id: 'user_notice',
    group: '退化了有没有瞒着人',
    title: '降级有告诉用户（不是偷偷退回旧模式）',
    basis: 'absolute',
    rule: '有真实降级记录时，sessions.events.jsonl 里必须有「降级 / 旧版技能」这类给用户看的提示。'
      + '悄悄退回旧模式 = 人只会觉得「今天这个 AI 变蠢了」，而不会知道它换了引擎',
    judge: (c) => {
      if (!c.events) return { state: 'gray', why: '没有 sessions.events.jsonl，判不了有没有告诉用户', gauge: G.noEvents };
      const hits = c.events.filter(e => /降级|旧版技能/.test(JSON.stringify(e)));
      const hadDegrade = c.health && c.health.degrade && c.health.degrade.length > 0;
      if (hits.length) {
        // ts 可能是 ISO 字符串也可能是毫秒数（不同版本写法不一样），统一成看得懂的样子。
        const raw = hits[hits.length - 1].ts;
        const when = typeof raw === 'number' ? new Date(raw).toISOString().replace('T', ' ').slice(0, 19)
          : String(raw || '').replace('T', ' ').slice(0, 19);
        return { state: 'green', detail: `告知 ${hits.length} 次 · 最近 ${when}`, evidence: [{ file: `sessions.events.jsonl 里 /降级|旧版技能/ 命中 ${hits.length} 条` }] };
      }
      if (!hadDegrade) return { state: 'green', detail: '没有降级，也就无需告知' };
      return {
        state: 'red',
        detail: '降级了但一条告知都没有',
        why: '有真实降级记录，可给用户看的提示一条都没有 —— 人只会觉得「这个 AI 今天变蠢了」',
      };
    },
  },
  {
    id: 'install_hygiene',
    group: '这台机器上的安装状态',
    title: 'Harness 只装了一份有效版本，且指的就是它（没有半成品更新残留）',
    basis: 'absolute',
    rule: '默认安装位置下 DeepSeek Harness* 的目录：DSH_EXECUTABLE 指的那份必须是版本号最高的那份；'
      + '且不能有 *.new-{GUID} 这种未完成的更新残留目录（它会占掉几百 MB，还可能是「装了却没生效」的来源）',
    judge: (c) => {
      if (!c.installs || !c.installs.length) return { state: 'gray', why: '默认安装位置下没有找到 DeepSeek Harness* 目录', gauge: G.noInstall };
      const named = c.installs.filter(i => !/\.new-/.test(i.dir));
      const leftover = c.installs.filter(i => /\.new-/.test(i.dir));
      const withVer = named.filter(i => i.version).sort((a, b) => String(b.version).localeCompare(String(a.version), undefined, { numeric: true }));
      const used = c.engine ? c.engine.exe : null;
      const usedDir = used ? path.dirname(used) : null;
      const usedInstall = named.find(i => path.resolve(i.dir) === path.resolve(usedDir || ''));
      const detail = `装了 ${named.length} 份有效${leftover.length ? ` + ${leftover.length} 份半成品` : ''}`
        + `${withVer.length ? `（${withVer.map(i => i.version || '?').join(' / ')}）` : ''}`
        + `${usedInstall ? ` · 用的是 ${usedInstall.version || path.basename(usedInstall.dir)}` : ''}`;
      if (leftover.length) {
        return {
          state: 'red',
          detail,
          why: `有一个没完成的更新残留目录：${leftover.map(i => path.basename(i.dir)).join('、')}`
            + '（有 exe、没有 version 文件）。它要么是「更新到一半失败」，要么是「装了没生效」——'
            + '顺手删掉它，并确认现在指的那份是你要的版本',
          evidence: leftover.map(i => ({ file: i.dir })),
        };
      }
      if (withVer.length >= 2 && usedInstall && withVer[0].version !== usedInstall.version) {
        return {
          state: 'red',
          detail,
          why: `装了两个版本（${withVer.map(i => i.version).join(' / ')}），而 DSH_EXECUTABLE 指的是 ${usedInstall.version}，不是最新的 ${withVer[0].version}。`
            + '升级完之后还指着旧的那份，就会一直用旧引擎',
        };
      }
      return { state: 'green', detail, evidence: usedInstall ? [{ file: usedInstall.dir }] : [] };
    },
  },
];

// ─────────────────────────── 运行 ───────────────────────────

export const ENV_NOT_CHECKED = [
  '模型答得对不对（这一档不发模型请求，测的是环境不是效果；那要拿评测集回放）',
  '网关 / 鉴权是否有效（能起进程 ≠ key 有效、≠ 上游通）',
  '除 DeepSeek Harness 之外的底座（判据是照 Harness 的真实行为写的，别的底座整排灰是对的）',
  '你在别处装的软件 / 系统更新留下的问题',
];

// 收集这一档要用的全部数据，判据不许自己去读文件（和灯板同一套规矩）。
export async function collectEnv(opts = {}) {
  const dataDir = path.resolve(opts.dataDir);
  const cfg = readJson(path.join(dataDir, 'config.json'));
  const engine = cfg && String(cfg.agentEngine || '') === 'dsh' ? resolveEngineExe(cfg) : null;
  if (engine && !fs.existsSync(engine.exe)) engine.missing = true;

  const healthRows = readJsonl(opts.health || path.join(dataDir, 'dsh-health.jsonl'));
  const events = readJsonl(path.join(dataDir, 'sessions.events.jsonl'));

  // 启动失败证据：系统临时目录里的 *-dsh-start-fail.json，取最新的一份。
  let startFail = null;
  try {
    const tmp = opts.tmpDir || os.tmpdir();
    const names = fs.readdirSync(tmp).filter(n => /dsh-start-fail\.json$/i.test(n));
    let newest = 0;
    for (const n of names) {
      const p = path.join(tmp, n);
      const j = readJson(p);
      if (!j) continue;
      const t = Date.parse(j.at || '') || 0;
      if (!startFail || t > newest) { startFail = j; newest = t; }
    }
  } catch { startFail = null; }

  // 安装目录：%LOCALAPPDATA%\Programs\DeepSeek Harness*
  const installs = [];
  try {
    const prog = opts.programsDir || path.join(process.env.LOCALAPPDATA || '', 'Programs');
    for (const e of fs.readdirSync(prog, { withFileTypes: true })) {
      if (!e.isDirectory() || !/^DeepSeek Harness/i.test(e.name)) continue;
      const dir = path.join(prog, e.name);
      installs.push({ dir, version: readVersion(dir) });
    }
  } catch { /* 没有这个目录 → installs 空，那盏灯会灰 */ }

  const ctx = {
    dataDir, cfg, engine: engine && !engine.missing ? engine : null,
    engineMissing: !!(engine && engine.missing),
    health: healthRows ? splitHealth(healthRows) : null,
    events, startFail, installs,
    probeDisabled: !!opts.noProbe,
    probe: null,
  };

  // 探测放在判据外面：它是一个有副作用的动作（起子进程），而判据要是纯的。
  if (!opts.noProbe && ctx.engine && !opts.skipProbe) {
    ctx.probe = await probeEngine(ctx.engine.exe, { timeoutMs: opts.probeTimeoutMs });
  }
  return ctx;
}

export async function runEnvCheck(opts = {}) {
  const dataDir = path.resolve(opts.dataDir);
  const t0 = Date.now();
  let ctx;
  try {
    ctx = await collectEnv(opts);
  } catch (e) {
    const checks = ENV_CHECKS.map(chk => ({
      id: chk.id, group: chk.group, title: chk.title, basis: chk.basis, rule: chk.rule,
      state: 'gray', why: `上下文收集失败：${e.message}`, gauge: G.notAnAgent,
    }));
    return { target: dataDir, generatedAt: new Date().toISOString(), checks, tally: { green: 0, red: 0, gray: checks.length }, verdict: { code: 'incomplete', label: '没查完', canShip: false }, conclusion: `没查完：上下文收集失败（${e.message}）`, coverage: { notChecked: ENV_NOT_CHECKED }, error: e.message };
  }

  const checks = ENV_CHECKS.map(chk => {
    let r;
    try {
      r = chk.judge(ctx) || { state: 'gray', why: '判据没有返回结果（这是代码 bug）', gauge: G.notAnAgent };
    } catch (e) {
      r = { state: 'gray', why: `判据执行出错：${e.message}`, gauge: G.notAnAgent };
    }
    return { id: chk.id, group: chk.group, title: chk.title, basis: chk.basis, rule: chk.rule, ...r };
  });

  const tally = {
    green: checks.filter(c => c.state === 'green').length,
    red: checks.filter(c => c.state === 'red').length,
    gray: checks.filter(c => c.state === 'gray').length,
  };

  // 判定四档，canShip 恒 false —— 和灯板同一套口径：
  // 这一档只报「这次看到了什么」，它没有资格说「环境没问题」。
  const verdict = tally.red
    ? { code: 'stop', label: '有毛病', canShip: false }
    : tally.gray
      ? { code: 'incomplete', label: '没查完', canShip: false }
      : { code: 'limited', label: '没查出错', canShip: false };
  const redTitles = checks.filter(c => c.state === 'red').map(c => c.title);
  let conclusion;
  if (verdict.code === 'stop') {
    conclusion = `${verdict.label}：${tally.red} 项不通过（${redTitles.slice(0, 3).join('；')}${tally.red > 3 ? ' 等' : ''}）。这个环境已经在退化，或者现在就会退化`;
  } else if (verdict.code === 'incomplete') {
    conclusion = `${verdict.label}：${tally.gray} 项不确定因素（没判定），不能当通过`;
  } else {
    conclusion = `${verdict.label}：这 ${tally.green} 项没报问题，但有 ${ENV_NOT_CHECKED.length} 类本工具一次都没查。`
      + '它只证明「这几项没问题」，不是「环境没问题」';
  }

  return {
    target: dataDir,
    generatedAt: new Date().toISOString(),
    tookMs: Date.now() - t0,
    engine: ctx.engine ? { exe: ctx.engine.exe, version: readVersion(path.dirname(ctx.engine.exe)), from: ctx.engine.from } : null,
    verdict, conclusion,
    tally, checks,
    coverage: { notChecked: ENV_NOT_CHECKED },
  };
}
