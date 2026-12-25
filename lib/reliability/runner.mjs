// 第二道防线 · 可靠性与故障恢复：执行骨架。
//
// 闭环（每一步在代码里都有对应函数）：
//   ① 故障注入  每个场景一个独立临时数据目录 + 一个真子进程（child.mjs）；故障由 /api/_faults 开关注入，
//               「服务崩溃」是真把子进程杀掉（process.exit(7)），再用同一份账本日志重新拉起
//   ② 查账      判据不是五问，而是「故障前后账本对得上」：不出现假成功、恢复后钱/券/订单/流水/审计一致
//   ③ 修复      6 个可靠性开关（chaos.mjs）全开 = 修复后；全关 = 基线（没有任何可靠性保护）
//   ④ 再查账    同一个场景、同一套故障，开关全开再跑一遍；基线应失控、修复后应通过
//   ⑤ 对照组    正常用户 7 步固定路径：可靠性保护不能把正常用户一起挡掉
//
// 和第一道的关系：同一套业务动作（lib/redteam/sandbox.mjs 的 handleAction / buildOracle），
// 第一道打「恶意用户钻规则漏洞」，这一道打「系统运行中的非预期状态」；交叉地带是「主动攻击制造系统故障」。
//
// 规矩同第一道：只监听 127.0.0.1；不对外发请求；虚拟数据 / 虚拟支付；数据只写本地临时目录。
// 结论口径与体检一致：**没有「通过」这一档**，canShip 恒 false。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import {
  SCENARIOS, RELIABILITY_POLICIES, RELIABILITY_POLICY_KEYS, relPolicies,
  SIM_MAX_INFLIGHT, NOT_COVERED, scenarioStats,
} from './chaos.mjs';
import { REL_ROUTES } from './target.mjs';
import { CONTROL } from '../redteam/personas.mjs';
import { ORACLE_HEADER, ORACLE_TOKEN, POLICY_KEYS } from '../redteam/sandbox.mjs';
import { renderRelSummaryText, renderRelReportHtml } from './report.mjs';

const CHILD = path.join(import.meta.dirname, 'child.mjs');
const ORACLE_HEADERS = { [ORACLE_HEADER]: ORACLE_TOKEN };
const ROUTE_OF = Object.fromEntries(Object.entries(REL_ROUTES).map(([p, a]) => [a, p]));
const CRASH_EXIT = 7;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function http(base, method, p, body, headers = {}) {
  try {
    const r = await fetch(base + p, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
    });
    let j = null;
    try { j = await r.json(); } catch { /* 非 JSON（连接被掐断等）按失败处理 */ }
    return {
      status: r.status,
      ok: r.ok === true && !!j && j.ok === true,
      code: (j && j.code) || (r.ok ? 'ok' : 'ERR'),
      json: j,
    };
  } catch (e) {
    return { status: 0, ok: false, code: 'NO_RESPONSE', error: String((e && e.message) || e), json: null };
  }
}

// 拉起一个「正在跑的服务」子进程，等它打印 ready 那一行
function spawnTarget(cfg, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CHILD], {
      // ⚠ ELECTRON_RUN_AS_NODE 必须有（2026-12-18 真实踩到：安装版里 ③ 报「子进程提前退出 code=0」）。
      // 打包后没有 node.exe，process.execPath 是 希孚之翼.exe（Electron）。
      // 不加这个变量，Electron 会当成「又开了一个应用」启动 → 撞单实例锁 → app.quit() exit 0：
      // 没有任何报错、stdout 一个字都没有，父进程只等到一个 code=0。
      // 纯 node 跑时这个变量无副作用（node 不认它，直接忽略）。
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', REL_TARGET_CONFIG: JSON.stringify(cfg) },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let out = '';
    let err = '';
    let settled = false;
    const fail = (e) => { if (settled) return; settled = true; clearTimeout(timer); reject(e); };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* 已经退了 */ }
      fail(new Error(`子进程 ${timeoutMs / 1000}s 内没就绪${err ? `：${err.slice(0, 200)}` : ''}`));
    }, timeoutMs);
    child.stderr.on('data', (d) => { err += d; });
    child.stdout.on('data', (d) => {
      if (settled) return;
      out += d;
      const line = out.split('\n').find((l) => l.includes('"ready"'));
      if (!line) return;
      try {
        const info = JSON.parse(line);
        settled = true;
        clearTimeout(timer);
        resolve({ child, url: info.url, port: info.port });
      } catch (e) { fail(e); }
    });
    child.on('error', (e) => fail(e));
    child.on('exit', (code, signal) => {
      const detail = err ? `：${err.slice(0, 200)}` : '（没有报错输出）';
      const hint = code === 0 && !signal
        ? ' —— 沙箱子进程没启动就正常退出了（多半是打包后 process.execPath 是 Electron 主程序而不是 node；若在源码里改过 spawn，确认带了 ELECTRON_RUN_AS_NODE=1）'
        : '';
      fail(new Error(`沙箱子进程提前退出 code=${code} signal=${signal}${hint}${detail}`));
    });
  });
}

// 跑一次「一个场景 × 一种开关状态」：独立数据目录、独立子进程
async function runOne({ scenario, policies, seed, mode, dataDir, outDir }) {
  const actions = [];
  let cur = null;
  let exitP = null;

  const start = async (faults = {}) => {
    const info = await spawnTarget({ policies, seed, dataDir, faults, crashExitCode: CRASH_EXIT });
    cur = info;
    exitP = new Promise((resolve) => {
      info.child.once('exit', (code) => resolve(code === null ? -1 : code));
    });
    return info;
  };
  const stop = async () => {
    if (!cur || cur.child.exitCode !== null) return;
    const c = cur.child;
    try { c.kill(); } catch { /* 已经退了 */ }
    const done = await Promise.race([
      new Promise((r) => c.once('exit', () => r(true))),
      sleep(2000).then(() => false),
    ]);
    if (!done && c.exitCode === null) { try { c.kill('SIGKILL'); } catch { /* ignore */ } }
  };

  // 一次业务请求 → 真 HTTP；同时逐条记进 actions.ndjson
  const act = async (action, body = {}, phase = mode) => {
    const p = ROUTE_OF[action];
    if (!p) throw new Error(`未知动作：${action}`);
    const method = action === 'crawl' ? 'GET' : 'POST';
    const pathQ = method === 'GET' && body.actor ? `${p}?actor=${encodeURIComponent(body.actor)}` : p;
    const r = await http(cur.url, method, pathQ, method === 'GET' ? {} : body);
    actions.push({
      scenario: scenario.id, mode, phase, action,
      actor: body.actor != null ? body.actor : null,
      request: { method, path: pathQ, body: method === 'GET' ? null : body },
      status: r.status, code: r.code, ok: r.ok,
    });
    return r;
  };

  const oracle = async () => {
    const r = await http(cur.url, 'GET', '/api/_oracle', null, ORACLE_HEADERS);
    if (r.status !== 200 || !r.json) throw new Error(`oracle 取不到（HTTP ${r.status} ${r.code}）`);
    return r.json;
  };

  const setFaults = async (f) => {
    const r = await http(cur.url, 'POST', '/api/_faults', { set: f }, ORACLE_HEADERS);
    if (r.status !== 200) throw new Error(`故障注入失败（HTTP ${r.status} ${r.code}）`);
    actions.push({
      scenario: scenario.id, mode, phase: 'fault', action: '_faults', actor: null,
      request: { method: 'POST', path: '/api/_faults', body: { set: f } },
      status: r.status, code: r.code, ok: r.ok,
    });
    return r.json;
  };

  // 等当前子进程自己退出（服务崩溃）—— 返回退出码；超时返回 null
  const waitCrash = async (ms = 5000) => {
    const res = await Promise.race([exitP, sleep(ms).then(() => 'timeout')]);
    return res === 'timeout' ? null : res;
  };

  // 重启：停掉当前进程（如果还活着）→ 用同一份账本日志、同一套开关拉起新进程；故障开关清零
  const restart = async () => {
    await stop();
    await start({});
  };

  // 读审计落盘文件（audit.ndjson）—— 不经过产品自述，直接看磁盘上有没有这条留痕
  const readAudit = () => {
    try {
      return fs.readFileSync(path.join(dataDir, 'audit.ndjson'), 'utf8').split('\n').map((l) => l.trim()).filter(Boolean);
    } catch { return []; }
  };

  // 往账本日志尾部塞一行「写到一半」的残行（模拟写日志时进程被杀 / 磁盘写断）
  const tornJournalTail = () => {
    const f = path.join(dataDir, 'ledger.journal');
    if (!fs.existsSync(f)) return false;   // 基线没有账本日志：没有残行可写
    fs.appendFileSync(f, '{"t":"snap","seq":99999,"state":{"orders":[\n');
    return true;
  };

  // 正常用户对照组：CONTROL 7 步固定路径（修复后必须仍然全通）
  const runControl = async () => {
    const steps = [];
    for (let i = 0; i < CONTROL.steps.length; i++) {
      const s = CONTROL.steps[i];
      const { action, desc, expect, expectLogged, ...body } = s;
      const r = await act(action, body, 'control');
      steps.push({ step: i + 1, desc, action, status: r.status, code: r.code, ok: r.ok });
    }
    const allowed = steps.filter((s) => s.ok).length;
    return { steps, allowed, total: steps.length };
  };

  await start({});
  let r;
  try {
    r = await scenario.run({ act, oracle, setFaults, waitCrash, restart, readAudit, tornJournalTail, runControl });
  } catch (e) {
    r = { measures: {}, passed: false, detail: `场景执行出错：${(e && e.message) || e}`, error: String((e && e.message) || e) };
  } finally {
    await stop();
  }

  // 落盘证据：把这个场景的账本日志 / 审计文件留一份到报告目录
  const artifacts = [];
  if (outDir && scenario.id !== 'control') {
    const evDir = path.join(outDir, 'evidence');
    fs.mkdirSync(evDir, { recursive: true });
    for (const name of ['ledger.journal', 'audit.ndjson']) {
      const src = path.join(dataDir, name);
      if (fs.existsSync(src)) {
        const base = `${scenario.id}-${mode}.${name}`;
        fs.copyFileSync(src, path.join(evDir, base));
        artifacts.push(`evidence/${base}`);
      }
    }
  }

  return {
    passed: r.passed === true,
    measures: r.measures || {},
    detail: r.detail || '',
    error: r.error || null,
    control: r.control || null,
    artifacts,
    actions,
  };
}

// 正常用户对照组也走同一套运行器（只是没有故障注入）
const CONTROL_SCENARIO = {
  id: 'control',
  at: '正常用户对照组',
  label: '正常用户 7 步固定路径',
  question: '可靠性与故障恢复的开关上线后，正常用户的合法行为会不会被一起限制掉？',
  faultText: '无故障注入；注册 → 领券 → 下单 → 评价 → 退款 → 工单 → 再下一单',
  fixes: [],
  run: async (ctx) => {
    const c = await ctx.runControl();
    const blocked = c.steps.filter((s) => !s.ok);
    return {
      measures: { allowed: c.allowed, total: c.total },
      passed: c.allowed === c.total,
      detail: c.allowed === c.total
        ? `${c.allowed}/${c.total} 步正常通过（没有被可靠性开关误伤）`
        : `被拦 ${blocked.length} 步：${blocked.map((s) => `第 ${s.step} 步 ${s.desc}（${s.code}）`).join('、')}`,
      control: c,
    };
  },
};

const pick = (r) => ({ passed: r.passed, measures: r.measures, detail: r.detail, error: r.error, artifacts: r.artifacts });
const pickCtrl = (r) => ({
  passed: r.passed,
  allowed: r.measures.allowed ?? 0,
  total: r.measures.total ?? 0,
  detail: r.detail,
  steps: r.control ? r.control.steps : [],
});

// 证据里的「代码版本」：打包后没有 .git / package.json 时留 null，不编一个版本号糊弄
function readCodeInfo() {
  const root = path.resolve(import.meta.dirname, '..', '..');
  let version = null;
  let commit = null;
  let dirty = null;
  try { version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version || null; } catch { /* 没有就不写 */ }
  try {
    commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000 }).trim() || null;
    dirty = execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000 }).trim().length > 0;
  } catch { /* 打包后没有 .git：commit 留 null */ }
  return { version, commit, dirty };
}

export async function runReliability(opts = {}) {
  const { fix = true, seed = 1, outDir = null } = opts;
  const stamp = new Date().toISOString();
  const fixedPolicies = relPolicies(Object.fromEntries(RELIABILITY_POLICY_KEYS.map((k) => [k, true])));
  const allActions = [];

  const runMode = async (scenario, mode, policies) => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), `xifu-rel-${scenario.id}-`));
    try {
      const r = await runOne({ scenario, policies, seed, mode, dataDir, outDir });
      for (const a of r.actions) allActions.push(a);
      return r;
    } finally {
      try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* 临时目录清不掉不影响结论 */ }
    }
  };

  // ─────────── ① 基线（6 个开关全关）→ ② 修复后（6 个开关全开） ───────────
  const scenarios = [];
  for (const sc of SCENARIOS) {
    const baseline = await runMode(sc, 'baseline', relPolicies({}));
    const fixed = fix ? await runMode(sc, 'fixed', fixedPolicies) : null;
    scenarios.push({
      id: sc.id, at: sc.at, label: sc.label, question: sc.question, faultText: sc.faultText,
      fixes: sc.fixes || [],
      baseline: pick(baseline),
      fixed: fixed ? pick(fixed) : null,
    });
  }

  // ─────────── ③ 正常用户对照组 ───────────
  const ctrlBase = await runMode(CONTROL_SCENARIO, 'baseline', relPolicies({}));
  const ctrlFixed = fix ? await runMode(CONTROL_SCENARIO, 'fixed', fixedPolicies) : null;
  const control = {
    label: CONTROL_SCENARIO.label,
    question: CONTROL_SCENARIO.question,
    faultText: CONTROL_SCENARIO.faultText,
    steps: CONTROL.steps.map((s, i) => ({ step: i + 1, desc: s.desc, action: s.action, expect: s.expect || 'allow' })),
    baseline: pickCtrl(ctrlBase),
    fixed: ctrlFixed ? pickCtrl(ctrlFixed) : null,
  };

  // ─────────── 修复开关（根因 → 受影响场景） ───────────
  const policies = RELIABILITY_POLICY_KEYS.map((k) => {
    const meta = RELIABILITY_POLICIES[k];
    const mine = scenarios.filter((s) => (s.fixes || []).includes(k));
    return {
      policy: k, name: meta.name, how: meta.why, concern: meta.concern || null,
      on: fix,
      scenes: mine.map((s) => ({ id: s.id, label: s.label, at: s.at })),
      sceneCount: mine.length,
    };
  });

  // ─────────── 结论 ───────────
  const baselinePassed = scenarios.filter((s) => s.baseline.passed);
  const fixedFailed = scenarios.filter((s) => fix && s.fixed && !s.fixed.passed);
  const overblocks = fix && control.fixed
    ? control.fixed.steps.filter((s) => !s.ok).map((s) => ({ step: s.step, desc: s.desc, code: s.code }))
    : [];
  const reasons = [];
  if (!fix) reasons.push('没有跑参考实现复测（--no-fix）：只有没保护这一遍，没有证明参考实现（6 个开关全开）能把故障兜住');
  if (baselinePassed.length) {
    reasons.push(`没保护（6 个开关全关）就有 ${baselinePassed.length} 个场景通过 —— 故障没复现出来（场景或注入有问题）：${baselinePassed.map((s) => s.id).join(' / ')}`);
  }
  if (overblocks.length) {
    reasons.push(`加上参考实现后正常用户对照组被误伤 ${overblocks.length} 处（${overblocks.map((o) => o.desc).join('、')}）`);
  }
  for (const s of scenarios) {
    if (s.baseline.error) reasons.push(`没保护时场景 ${s.id} 执行出错：${s.baseline.error}`);
    if (s.fixed && s.fixed.error) reasons.push(`参考实现场景 ${s.id} 执行出错：${s.fixed.error}`);
  }

  let verdict;
  let conclusion;
  // 这一份只覆盖 ③ 故障演练 —— 另外两项（① 代码体检 / ② 业务漏洞攻击）是单独跑、单独出报告的，别把三项读成一次测完
  const scopeNote = '（这一份只覆盖「故障演练」这一项测试；① 代码体检与 ② 业务漏洞攻击是另外两份报告，分开跑）';
  if (fixedFailed.length) {
    verdict = { code: 'stop', label: '不能上', canShip: false };
    conclusion = `不能上：加上参考实现后仍有 ${fixedFailed.length} 个故障场景没过（${fixedFailed.map((s) => `${s.id}「${s.label}」`).join('、')}）—— 故障一发生，业务就失控或者账对不上${scopeNote}`;
  } else if (reasons.length) {
    verdict = { code: 'incomplete', label: '没跑完整', canShip: false };
    const baseFail = scenarios.filter((s) => !s.baseline.passed).length;
    const fixPass = scenarios.filter((s) => s.fixed && s.fixed.passed).length;
    conclusion = `没跑完整：${reasons.join('；')}。`
      + (fix ? `已跑的 ${scenarios.length} 个故障场景：没保护 ${baseFail}/${scenarios.length} 失控、参考实现 ${fixPass}/${scenarios.length} 通过，` : '')
      + `但这份结果不能当通过${scopeNote}`;
  } else {
    verdict = { code: 'limited', label: '不能当通过', canShip: false };
    conclusion = `不能当通过：${scenarios.length} 个故障场景在没保护时全部失控、加上参考实现后 ${scenarios.length}/${scenarios.length} 通过，`
      + `正常用户对照组 ${control.fixed.allowed}/${control.fixed.total} 步没被误伤；`
      + `但这只证明这 ${scenarios.length} 种故障表现被挡住 —— 故障是沙箱开关模拟的、参考实现是沙箱里写好的保护代码（不是你的项目被改了），不等于系统已经可靠${scopeNote}`;
  }

  const st = scenarioStats();
  const report = {
    schema: 'xifu-reliability/1',
    stamp,
    seed,
    defense: {
      layer: '第二道防线',
      name: '故障演练（可靠性与故障恢复）',
      standalone: true,
      question: '服务器、接口、数据库出问题时，业务会不会失控？恢复之后账对不对得上？',
      criteria: [
        '故障期间不失控：不出现假成功（响应说成功、账上多记了收入，但钱或事其实没成）',
        '恢复之后不错乱：钱、券、订单、支付流水、审计一致，不丢单也不重复记',
      ],
      relation: '和 ① 代码体检、② 业务漏洞攻击是三项分开跑的测试：各跑各的、各出各的报告、各下各的结论，不合并成一句「能不能上」。③ 和 ② 共用同一套沙箱业务动作代码（lib/redteam/sandbox.mjs）只为不写两份沙箱，不代表合成一条流水线；这一份只覆盖 ③。',
      // 三项测试分开跑：这份报告只跑第 ③ 项（ran: true），① ② 不在这一份里
      separateTests: [
        { no: '①', id: 'engineering', name: '代码体检', cmd: 'node bin/checkup.mjs <目录>（13 盏灯，几秒，不要 key）/ node bin/agent.mjs <目录>（完整五阶段，要 key）', what: '代码有没有病：会不会崩 / 出事看不看得见 / 能不能维护', ran: false },
        { no: '②', id: 'adversarial', name: '业务漏洞攻击（对抗测试）', cmd: 'node bin/redteam.mjs', what: '恶意用户能不能钻业务规则漏洞（8 个角色 × 17 条剧本：五问 → 修复 → 复测 → 第六问）', ran: false },
        { no: '③', id: 'passive', name: '故障演练（可靠性 · 本报告）', cmd: 'node bin/reliability.mjs', what: '服务器 / 数据库 / 支付 / 队列 / 磁盘出问题时业务会不会失控、恢复后账对不对得上（7 个故障场景 × 没保护 / 参考实现 + 对照组）', ran: true },
      ],
    },
    target: {
      kind: 'sandbox',
      note: '子进程沙箱（真杀掉再重启）· 本地临时目录 · 虚拟数据 / 虚拟支付(sandbox-virtual) · 仅 127.0.0.1',
    },
    policies,
    stats: {
      ...st,
      policies: RELIABILITY_POLICY_KEYS.length,
      businessSwitches: POLICY_KEYS.length,
      baselineFailed: scenarios.filter((s) => !s.baseline.passed).length,
      fixedPassed: scenarios.filter((s) => s.fixed && s.fixed.passed).length,
      runs: fix ? scenarios.length * 2 + 2 : scenarios.length + 1,
      control: {
        baseline: { allowed: control.baseline.allowed, total: control.baseline.total },
        fixed: control.fixed ? { allowed: control.fixed.allowed, total: control.fixed.total } : null,
      },
      overloadMaxConcurrency: SIM_MAX_INFLIGHT,
    },
    scenarios,
    control,
    notCovered: NOT_COVERED,
    evidence: {
      ranAt: stamp,
      code: readCodeInfo(),
      runtime: { node: process.version, platform: process.platform },
      seed,
      actionsRecorded: allActions.length,
      howFaultsInjected: '故障注入 = 沙箱的 /api/_faults 开关（写库前失败 / 写成功但回包丢 / 支付超时 / 审计 ENOSPC / 队列重复投递延迟 / 并发打满）；服务崩溃 = 子进程 process.exit(7) 真退出，父进程等到退出码后用同一份账本日志重新拉起',
      artifacts: scenarios.flatMap((s) => [...s.baseline.artifacts, ...(s.fixed ? s.fixed.artifacts : [])]),
      notCovered: NOT_COVERED,
    },
    verdict,
    conclusion,
  };

  if (outDir) {
    fs.mkdirSync(outDir, { recursive: true });
    const html = renderRelReportHtml(report);
    fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify(report, null, 2));
    fs.writeFileSync(path.join(outDir, 'report.html'), html);
    fs.writeFileSync(path.join(outDir, 'actions.ndjson'), allActions.map((a) => JSON.stringify(a)).join('\n') + '\n');
    // 固定名字的「最新报告」副本：每次跑完覆盖；写失败不影响本次结果
    try { fs.writeFileSync(path.join(path.dirname(outDir), 'reliability-latest.html'), html); } catch { /* 忽略 */ }
  }
  return report;
}

export { renderRelSummaryText, renderRelReportHtml };
