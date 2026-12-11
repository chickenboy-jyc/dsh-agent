// UI 自检：用真浏览器跑一次页面，把"看得对不对"变成可读的数字。
//
// 为什么需要它：这个工具的价值全在页面上（链路、归因、判定），
// 而这些恰好是最容易"看起来能跑其实没渲染"的部分 ——
// 事件到了但画不出来、卡片撑破、判定面板永远空白、回放没有 token。
// 靠肉眼看截图发现不了多少，因为问题常常是"少了"，不是"错了"。
//
// 它检查的是"能不能证明渲染正确"，不是"好不好看"：
//   步数 / 脏文本 / 空步骤 / 横向溢出 / 相邻重叠 / 滚动容器 /
//   三块面板是否出现 / 结论条数 / 历史回放是否还原判定与 token / JS 报错数
//
// 用法：
//   node bin/server.mjs                 （另开一个窗口）
//   node bin/uicheck.mjs                （默认预演模式，几十秒）
//   node bin/uicheck.mjs real           （真实模式，要 key，可能两分钟）
//
// 注意：这里必须走 CDP 真等，不能用 --dump-dom。
// --dump-dom 靠 virtual-time-budget 快进定时器，而 SSE 的等待是真实网络时间，
// 快进会把"等 60 秒"的轮询在几百毫秒内耗尽，于是页面还没跑完就被判"没结果"。
// 这不是产品的 bug，是验证方法的 bug —— 踩过一次，记在这。

import { spawn, execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const MODE = process.argv[2] === 'real' ? 'real' : 'mock';
// 剧本可指定。默认正常剧本（无故障注入），传 faults 走 mock-faults.json ——
// 归因面板只有在真有故障时才该出现，所以验它必须用故障剧本，
// 否则"面板坏了"和"这次没故障"长得一模一样。
const SCRIPT = process.argv[3] === 'faults' ? 'mock-faults.json' : '';
// 页面端口可指定。默认 7788，但 7788 被占用时（比如另一个会话正开着服务）
// 不能因此就测不了 —— 更不能去测另一个进程上的旧代码，那测出的结论是假的。
const PAGE_PORT = process.env.PAGE_PORT || 7788;
const QS = new URLSearchParams({ run: '1', mode: MODE });
if (SCRIPT) QS.set('script', SCRIPT);
const URL_PAGE = `http://127.0.0.1:${PAGE_PORT}/_uicheck.html?${QS}`;
const PORT = 9333;
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const IS_WIN = process.platform === 'win32';

// 一个每次都新建的 profile 目录。
// 之前用的是固定的 chrome-probe-profile，于是上一轮没清干净的浏览器
// 会和这一轮抢同一个 profile，行为互相干扰 —— 而且它会一直活着：
// 服务一重启，那个页面就再发起一次真实运行，在没人看着的时候烧 token。
const PROFILE = path.join(process.env.TEMP || '.', `chrome-uicheck-${process.pid}`);

// 杀掉整棵进程树。
// chrome.kill() 只杀直接子进程，渲染进程/GPU 进程会活下来继续跑页面 ——
// 这就是残留的来源，也是"为什么服务重启后会自己冒出一个真实运行"的答案。
function killTree(pid) {
  if (!pid) return;
  try {
    if (IS_WIN) execSync(`taskkill /F /T /PID ${pid}`, { stdio: 'ignore' });
    else process.kill(-pid, 'SIGKILL');
  } catch { /* 已经没了就算了 */ }
}

function cleanup() {
  killTree(chrome?.pid);
  try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch { /* 删不掉不影响结果 */ }
}

// 异常退出也要清（Ctrl+C、未捕获异常、进程被信号打断）
process.on('exit', cleanup);
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => { cleanup(); process.exit(130); });
}

const chrome = spawn(CHROME, [
  '--headless=new', '--disable-gpu', '--hide-scrollbars',
  `--remote-debugging-port=${PORT}`,
  '--user-data-dir=' + PROFILE,
  '--no-first-run', '--no-default-browser-check',
  '--window-size=1440,1000',
  URL_PAGE,
], { stdio: 'ignore', windowsHide: true });

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function getTarget() {
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/json`);
      const list = await r.json();
      const page = list.find(t => t.type === 'page' && t.url.includes('_uicheck'));
      if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
    } catch { /* 调试端口还没起来，下面 sleep 后继续重试 */ }
    await sleep(250);
  }
  throw new Error('连不上 Chrome 调试端口');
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

const wsUrl = await getTarget();
const ws = new WebSocket(wsUrl);
await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
const send = cdp(ws);

const evalJs = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  return r.result?.result?.value;
};

console.log('CDP 已连接，等页面跑完…');
const t0 = Date.now();
let ok = false;
for (let i = 0; i < 600; i++) {
  const title = await evalJs('document.title');
  if (title === 'uicheck-done') { ok = true; break; }
  // 步数在 iframe 里，不是顶层 document —— 这里查错地方就一直显示 0 步，
  // 看起来像"页面没动"，实际是读数读错了对象。
  const n = await evalJs("(document.getElementById('f').contentDocument || document).querySelectorAll('.step').length");
  // 顺便把探针自己写到"卡在哪一步"带出来。
  // 只报"0 步"等于什么都没说：可能是没开始、卡在等结果、也可能已经失败。
  const last = await evalJs("(document.getElementById('out').textContent || '').trim().split('\\n').pop()");
  if (i % 5 === 0) process.stdout.write(`  ${Math.round((Date.now() - t0) / 1000)}s  ${n} 步  ${last ? '| ' + String(last).slice(0, 60) : ''}\n`);
  await sleep(1000);
}

if (!ok) console.log('超时：页面没跑完');
const text = await evalJs("document.getElementById('out').textContent");
console.log('\n================ 探针结果 ================');
console.log(text);

ws.close();
// 走 cleanup 而不是 chrome.kill()：必须连渲染进程一起收掉，
// 否则那个页面会一直开着，服务重启时它自己再跑一遍真实模式。
cleanup();
process.exit(0);
