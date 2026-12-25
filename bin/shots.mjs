#!/usr/bin/env node
// 给 README 出截图。
//
// 为什么单独写一个：这个工具的价值全在页面上——灯板、链路、归因面板、缺口面板。
// 而 README 里全是用文字描述这些，等于让人凭想象。看文档的人不会先 `node bin/server.mjs --open`，
// 他只会看。一张截图抵三百行"我们的界面长这样"。
//
// 它做三件事，每件对应 README 里的一个卖点：
//   ① 灯板    —— 3 秒、不要 key。这是第一次打开的人该看到的第一个东西
//   ② 链路    —— 五阶段 + 归因面板。证明"错了不用猜"不是口号
//   ③ 回放    —— 同一次运行的链路能被重新拉出来，数字对得上
//
// 用法（先起服务）：
//   node bin/server.mjs
//   node bin/shots.mjs                # 写到 docs/img/
//   node bin/shots.mjs --out /tmp/x   # 换目录
//
// 和 uicheck 的区别：uicheck 是**断言**（量出数字，判红绿），
// 这个是**素材**（只截图，不判定）。所以它不做校验，失败也不该有人拿它当验收。

import { spawn, execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');

const MAJOR = Number(process.versions.node.split('.')[0]);
if (MAJOR < 22) {
  console.error(`\n  shots 需要 Node ≥ 22（当前 ${process.versions.node}），它用全局 WebSocket 连 CDP。\n`);
  process.exit(1);
}

const PAGE_PORT = process.env.PAGE_PORT || 7788;
const CDP_PORT = 9334;
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const IS_WIN = process.platform === 'win32';
const PROFILE = path.join(process.env.TEMP || '.', `chrome-shots-${process.pid}`);

const OUT = (() => {
  const i = process.argv.indexOf('--out');
  if (i > 0 && process.argv[i + 1]) return path.resolve(process.argv[i + 1]);
  return path.join(ROOT, 'docs', 'img');
})();

// 两个被测对象，不是一个 —— 这不是疏漏。
//
// 灯板扫的是**工程目录**（13 项判据里有锁文件、有 CI、有测试，单文件答不了），
// 而链路扫的可以是单个文件。原来两处都用 known-bugs.mjs，于是灯板那一步
// 直接报"不是一个目录"，截出来是一张空板子 —— 而且看起来像页面坏了。
const TARGET_BOARD = path.join(ROOT, 'fixtures', 'board-sample');
const TARGET_CHAIN = path.join(ROOT, 'fixtures', 'known-bugs.mjs');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function killTree(pid) {
  if (!pid) return;
  try {
    if (IS_WIN) execSync(`taskkill /F /T /PID ${pid}`, { stdio: 'ignore' });
    else process.kill(-pid, 'SIGKILL');
  } catch { /* 已经没了就算了 */ }
}

let chrome = null;
const cleanup = () => {
  killTree(chrome?.pid);
  try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch { /* 删不掉不影响结果 */ }
};
process.on('exit', cleanup);
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { cleanup(); process.exit(130); });

fs.mkdirSync(OUT, { recursive: true });

chrome = spawn(CHROME, [
  '--headless=new', '--disable-gpu', '--hide-scrollbars',
  `--remote-debugging-port=${CDP_PORT}`,
  '--user-data-dir=' + PROFILE,
  '--no-first-run', '--no-default-browser-check',
  '--window-size=1440,1100',
  `http://127.0.0.1:${PAGE_PORT}/`,
], { stdio: 'ignore', windowsHide: true });

async function pageWsUrl() {
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${CDP_PORT}/json`);
      const list = await r.json();
      const page = list.find(t => t.type === 'page' && t.url.startsWith(`http://127.0.0.1:${PAGE_PORT}/`));
      if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
    } catch { /* 端口还没起来 */ }
    await sleep(250);
  }
  throw new Error('连不上 Chrome 调试端口。是服务没起（node bin/server.mjs），还是本机没装 Chrome？');
}

function cdp(ws) {
  let id = 0;
  const pending = new Map();
  ws.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  });
  return (method, params = {}) => new Promise((res) => {
    const myId = ++id;
    pending.set(myId, res);
    ws.send(JSON.stringify({ id: myId, method, params }));
  });
}

const wsUrl = await pageWsUrl();
const ws = new WebSocket(wsUrl);
await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
const send = cdp(ws);

const evalJs = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.text + ' ' + (r.result.exceptionDetails.exception?.description || ''));
  return r.result?.result?.value;
};

await send('Page.enable');

// 截全页。
//
// 不用 --screenshot 那种一次性截图：它按视口截，灯板竖着放下来会比视口高，
// 截出来下半截是空的 —— 而"下半截是空的"在 README 里看着像页面坏了。
async function shoot(name, { fullPage = true } = {}) {
  let clip;
  if (fullPage) {
    const m = await send('Page.getLayoutMetrics');
    const h = Math.ceil(m.result.cssContentSize?.height || m.result.contentSize?.height || 1100);
    clip = { x: 0, y: 0, width: 1440, height: Math.min(h, 4000), scale: 1 };
  }
  const r = await send('Page.captureScreenshot', {
    format: 'png',
    captureBeyondViewport: fullPage,
    ...(clip ? { clip } : {}),
  });
  const p = path.join(OUT, name);
  fs.writeFileSync(p, Buffer.from(r.result.data, 'base64'));
  const kb = Math.round(fs.statSync(p).size / 1024);
  console.log(`  ${name}  ${clip ? clip.width + '×' + clip.height : '视口'}  ${kb} KB`);
  return p;
}

// 等一个条件成立。超时要说清"等的是什么" —— 光写"超时"等于让人从头猜。
async function until(desc, expr, timeoutMs = 120000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (await evalJs(expr)) return;
    await sleep(200);
  }
  throw new Error(`等了 ${Math.round(timeoutMs / 1000)} 秒，${desc} 一直没出现`);
}

console.log(`输出目录 ${OUT}`);
console.log(`灯板对象 ${TARGET_BOARD}`);
console.log(`链路对象 ${TARGET_CHAIN}\n`);

// ---------- ① 灯板：不勾 deep，只跑灯板（13 项判据） ----------
console.log('① 灯板');
await until('主界面骨架', "!!(document.getElementById('btnRun') && document.getElementById('deep'))");
// 2026-12-18：第一次打开会弹一次引导（#guide，盖住整页）。截图脚本用的是全新浏览器配置，
// 每次都是"第一次打开"——不先关掉它，拍出来每张图都被那层遮罩糊住。
await evalJs("(() => { const g = document.getElementById('guide'); if (g && !g.hidden) { const b = document.getElementById('guideClose'); if (b) b.click(); } return true; })()");
await evalJs(`
  (() => {
    const t = document.getElementById('target');
    t.value = ${JSON.stringify(TARGET_BOARD)};
    t.dispatchEvent(new Event('input', { bubbles: true }));
    const deep = document.getElementById('deep');
    if (deep.checked) { deep.checked = false; deep.dispatchEvent(new Event('change', { bubbles: true })); }
    return true;
  })()
`);
await evalJs("document.getElementById('btnRun').click(); true");

// 不能只等"#lights 有孩子"：那个容器一开始就画了 13 个半透明骨架，
// 等它非空等于在骨架阶段就放行，截出来是一片灰白的空板子。
// 所以等的是**骨架退场**：标题不再是"检查中…"，或者灯的状态词已经填上。
await until('灯板真正渲染出来（不是 13 个骨架）',
  "(() => { const m = document.getElementById('boardMeta'); const l = document.getElementById('lights');"
  + " if (!m || !l || l.hidden) return false;"
  + " const t = (m.textContent || '').trim();"
  + " if (/检查中/.test(t)) return false;"
  + " return l.children.length > 0 && ![...l.children].every(x => x.style.opacity === '0.35'); })()",
  90000);
await sleep(800);   // 让入场动画收尾，不然截出来是半透明的
await shoot('board.png');

// 顺手把这一刻的统计读出来，附在终端里 —— 截图和数字要能对上，
// 不然以后（页面变了）我分不清"图变了"还是"结论变了"。
const boardFacts = await evalJs(`
  (() => {
    const g = document.getElementById('pillG')?.textContent?.trim();
    const r = document.getElementById('pillR')?.textContent?.trim();
    const x = document.getElementById('pillX')?.textContent?.trim();
    return { pass: g, fail: r, unknown: x, lights: document.getElementById('lights')?.children.length };
  })()
`);
console.log(`   ${boardFacts.lights} 盏灯 / ${boardFacts.pass} · ${boardFacts.fail} · ${boardFacts.unknown}\n`);

// ---------- ② 链路 + 归因面板：勾 deep、预演、注入故障 ----------
console.log('② 链路（预演 + 注入四类故障，这样归因面板才会出现）');
await evalJs(`
  (() => {
    const t = document.getElementById('target');
    t.value = ${JSON.stringify(TARGET_CHAIN)};
    t.dispatchEvent(new Event('input', { bubbles: true }));
    const deep = document.getElementById('deep');
    if (!deep.checked) { deep.checked = true; deep.dispatchEvent(new Event('change', { bubbles: true })); }
    const seg = document.getElementById('modeSeg');
    if (seg) seg.querySelector('[data-mode="mock"]')?.click();
    const sel = document.getElementById('script');
    if (sel) { sel.value = 'mock-faults.json'; sel.dispatchEvent(new Event('change', { bubbles: true })); }
    return true;
  })()
`);
await evalJs("document.getElementById('btnRun').click(); true");
await until('链路跑完（判定面板里有内容）',
  "(() => { const v = document.getElementById('verdict'); return !!v && !document.getElementById('stage').hasAttribute('hidden') && (v.textContent || '').trim().length > 6 && document.getElementById('btnRun') && !document.getElementById('btnRun').disabled; })()",
  180000);
await sleep(1000);
await shoot('trace.png');

const traceFacts = await evalJs(`
  (() => {
    const steps = document.getElementById('trace')?.children.length;
    const verdict = (document.getElementById('verdict')?.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 40);
    const causes = document.getElementById('causes')?.children.length;
    const gaps = document.getElementById('gaps')?.children.length;
    return { steps, verdict, causes, gaps };
  })()
`);
console.log(`   ${traceFacts.steps} 步 / 判定「${traceFacts.verdict}」/ 归因 ${traceFacts.causes} 条 / 缺口 ${traceFacts.gaps} 条\n`);

// ---------- ③ 历史：证明跑过的东西都还在、都能重开 ----------
//
// 这一张故意和②不重样。原来这里截的是"回放之后的链路"，结果和②几乎
// 一模一样——两张图长得一样，读者会以为是同一张贴了两遍，
// 而它想证明的是"历史能重开"，那就该让历史列表本身入镜。
console.log('③ 历史列表');
await evalJs("document.getElementById('btnHistory').click(); true");
await until('历史抽屉打开且有记录',
  "(() => { const d = document.getElementById('drawer'); const r = document.getElementById('runs'); return !!d && !d.hasAttribute('hidden') && r && r.children.length > 0; })()",
  30000);
await sleep(600);
await shoot('history.png', { fullPage: false });

const histFacts = await evalJs(`
  (() => { const r = document.getElementById('runs'); return { rows: r ? r.children.length : 0 }; })()
`);
console.log(`   ${histFacts.rows} 条历史`);

// 顺手验一次回放：抽屉里点开一条，步数必须和实时那次一样。
// 对不上就说明"回放"是个装饰品 —— 而 README 拿它当卖点，所以必须真比一次。
const picked = await evalJs(`
  (() => {
    const rows = [...document.querySelectorAll('#runs > *')];
    const row = rows.find(x => /预演|mock/.test(x.textContent || '')) || rows[0];
    if (!row) return null;
    const label = (row.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 60);
    row.click();
    return label;
  })()
`);
console.log(`   回放选中：${picked}`);
await until('回放载入完成（步数计数器非 0）',
  "(() => { const c = document.getElementById('stepCount'); return !!c && /[1-9]/.test(c.textContent || ''); })()",
  60000);
await sleep(900);
await evalJs("document.getElementById('btnCloseDrawer')?.click(); true");
await sleep(400);

const replayFacts = await evalJs(`
  (() => ({
    steps: document.getElementById('trace')?.children.length,
    verdict: (document.getElementById('verdict')?.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 40),
  }))()
`);
console.log(`   ${replayFacts.steps} 步 / 判定「${replayFacts.verdict}」`);

// 回放和实时必须能对上。
if (traceFacts.steps !== replayFacts.steps) {
  console.log(`\n  ! 回放步数 ${replayFacts.steps} ≠ 实时步数 ${traceFacts.steps}。`);
  console.log('    这两个数对不上，README 里"回放能还原整条链路"就不能写。');
  process.exitCode = 2;
} else {
  console.log(`\n回放步数 = 实时步数 = ${traceFacts.steps}，对得上。`);
}
console.log(`截图已写到 ${OUT}`);
