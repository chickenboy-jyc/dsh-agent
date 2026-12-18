// Electron 主进程：把本地服务和窗口绑成一个应用。
//
// ── 为什么不直接双击 server.mjs ────────────────────────────────────
//
// 浏览器模式能用，但有三个实际麻烦：
//   1. 要先装 Node 20+，装完还得开个黑窗口不能关
//   2. 填路径靠手敲绝对路径，敲错一次就"路径不存在"，人开始怀疑工具坏了
//   3. 关了浏览器就找不回上次跑的东西（除非记得地址）
// 这三条都不影响"查得准不准"，但影响"会不会用第二次"。
//
// ── 为什么必须单实例 ──────────────────────────────────────────────
//
// 这是个踩出来的硬要求，不是好习惯：
// 外部检查器走 `npx --yes oxlint@latest`，多个实例同时跑会抢 npm 缓存目录，
// 结果是 cmd.exe 返回 5（access denied）、stdout 全空 —— 而灯板上显示的是
// "外部检查器没跑成"，看起来像环境坏了，实际是自己跟自己打架。
// 实测时机器上堆了 6 个实例，那盏灯就再也绿不回来。
//
// 所以：第二个实例不启动服务，直接把已有窗口顶到前面。

const { app, BrowserWindow, dialog, ipcMain, shell, Menu } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');

// ── 先立日志，再干别的 ────────────────────────────────────────────
//
// 这一段是必需的，不是多余的保险：打包后的 exe 一旦在主进程早期抛错，
// 表现是"双击闪一下什么都没发生"——没有窗口、没有报错、没有日志，
// 连"是不是我双击错了"都判断不了。实测第一版就是这样：
// 双击之后进程立即退出，唯一一行输出是 Chromium 的
// registration_protocol_win 警告（那是个无害警告，看着却像根因）。
//
// 所以：日志必须在 require('electron') 之后第一时间立起来。
const LOG = path.join(__dirname, '..', 'logs', 'electron.log');
function log(...parts) {
  const line = `${new Date().toISOString()} ${parts.join(' ')}`;
  try {
    fs.mkdirSync(path.dirname(LOG), { recursive: true });
    fs.appendFileSync(LOG, line + '\n');
  } catch { /* 日志写不了也不能因此挂掉 */ }
  try { console.log(line); } catch { /* GUI 模式下没有 stdout */ }
}
process.on('uncaughtException', (e) => log('[uncaught]', e.stack || e.message));
process.on('unhandledRejection', (r) => log('[reject]', r && r.stack || String(r)));

log('[boot] electron', process.versions.electron, 'node', process.versions.node);
log('[boot] exe', process.execPath);
log('[boot] resources', process.resourcesPath);

// 端口故意不用 7788（浏览器的默认口），避免和"命令行起的那个"抢。
// 抢的后果不是报错，是两边看起来都正常、实际一个在给另一个收尾 —— 最难查。
const PORT = process.env.DSH_PORT || '7799';
process.env.PORT = PORT;

const ROOT = path.join(__dirname, '..');
let win = null;
let splash = null;
let quitting = false;
let serverReady = false;
let serverError = null;
// 启动画面至少停这么久（ms）。这 3 秒和 electron/splash.html 里进度线的动画时长是同一个数：
// 进度线走满的那一刻，主窗口就该出来。服务起得比它快 → 等满 3 秒；起得慢 → 画面留着等它。
const SPLASH_MIN_MS = 3000;

// 单实例：拿不到锁就直接退出，并且让已有那个窗口浮上来。
const gotLock = app.requestSingleInstanceLock();
log('[boot] singleInstanceLock =', gotLock);
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });
  main();
}

function main() {
  // 菜单栏对这个工具没用（没有"文件/编辑"这类操作），
  // 但完全去掉之后 DevTools 和刷新快捷键也没了。留一个最小集合。
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    {
      label: '视图',
      submenu: [
        { role: 'reload', label: '重新加载' },
        { role: 'toggleDevTools', label: '开发者工具' },
        { type: 'separator' },
        { role: 'resetZoom', label: '实际大小' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '全屏' },
      ],
    },
  ]));

  app.whenReady().then(async () => {
    const t0 = Date.now();
    showSplash();
    await startServer();
    // 服务起得比 3 秒快：把剩下的时间等满（画面已经在了，这里只是不急着拉走）；
    // 起得比 3 秒慢：不再额外等，服务好了就走。
    const left = SPLASH_MIN_MS - (Date.now() - t0);
    if (left > 0) await new Promise(r => setTimeout(r, left));
    if (quitting) return;
    createWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', () => {
    // Windows 上关窗口就是退出。服务是主进程里的模块，跟着一起走。
    app.quit();
  });
}

// 在当前进程里把 HTTP 服务跑起来。
//
// 用动态 import 而不是 spawn 子进程：spawn 需要另一个 node 可执行文件，
// 打包之后机器上根本没有独立的 node.exe（只有 electron.exe），
// 而用 ELECTRON_RUN_AS_NODE 起自己又会让进程模型变复杂（退出、信号、单实例都要重做一遍）。
async function startServer() {
  try {
    await import(pathToFileURL(path.join(ROOT, 'bin', 'server.mjs')).href);
  } catch (e) {
    serverError = e.message;
    return;
  }
  // server.mjs 顶层会 listen，但 listen 是异步的 —— 这里探到真能应答为止，
  // 不能靠"模块加载完了"当作"服务好了"（那样窗口会先撞一次 ERR_CONNECTION_REFUSED）。
  //
  // 轮询里的错必须留住：失败页上写"15 秒没应答"没用，得告诉人最后撞的是什么
  // （ECONNREFUSED 是没起来，EADDRINUSE 是端口被占 —— 两种病因，两种修法）。
  let lastErr = null;
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/api/runs`, { signal: AbortSignal.timeout(1200) });
      if (r.ok) { serverReady = true; return; }
      lastErr = new Error(`HTTP ${r.status}`);
    } catch (e) {
      lastErr = e;
    }
    await new Promise(r => setTimeout(r, 250));
  }
  const tail = lastErr ? `；最后一次：${lastErr.cause?.code || lastErr.code || lastErr.message}` : '';
  serverError = `服务在 15 秒内没有应答（端口 ${PORT}）${tail}`;
  log('[server] 放弃等待', serverError);
}

// 启动画面：一张 16:9 的原画（electron/splash.jpg）+ 一条走 3 秒的进度线。
// 它不是"装饰"：主窗口读完数据前先有个画面，用户不会以为双击没反应；
// 也顺手把"服务起没起来"那几百毫秒到几秒的空白盖掉了。
function showSplash() {
  if (splash) return;
  splash = new BrowserWindow({
    width: 860,
    height: 484,          // 860/484 ≈ 1672/941，原画是 16:9
    useContentSize: true,
    frame: false,
    resizable: false,
    center: true,
    show: true,           // 立刻显示：晚一帧都会先闪一下桌面
    backgroundColor: '#050b16',   // 和页面底色一致，图还没解出来时也不是白屏
    title: '希孚之翼',
    icon: path.join(__dirname, 'app.ico'),
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: false },
  });
  splash.loadFile(path.join(__dirname, 'splash.html'));
  splash.on('closed', () => {
    splash = null;
    // 还在等服务/等 3 秒时被关掉（Alt+F4）：就别再开主窗口了，直接退。
    if (!win) { quitting = true; app.quit(); }
  });
}

function closeSplash() {
  if (splash && !splash.isDestroyed()) splash.close();
  splash = null;
}

function createWindow() {
  win = new BrowserWindow({
    width: 1180,
    height: 840,
    minWidth: 880,
    minHeight: 620,
    backgroundColor: '#ffffff',
    title: '希孚之翼',
    // 窗口/任务栏图标：打包后 app.ico 在 exe 旁边（build-exe 拷的），开发时在 electron/ 里。
    // 之前这里没写 icon，任务栏上是 Electron 默认的原子图标 —— 和产品无关。
    icon: path.join(__dirname, 'app.ico'),
    // 先隐藏，等页面画完再显示。否则会先闪一下白屏再出内容，
    // 在深色模式下白屏特别刺眼。
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  // 启动画面要等主窗口**真的画出内容**之后才收 —— 先关启动画面再 show 主窗口，
  // 中间会露出桌面（或一个白框），看着像闪了一下。
  win.once('ready-to-show', () => {
    win.show();
    closeSplash();
  });

  // 外链一律用系统浏览器打开。在应用窗口里跳走之后，人就回不来了
  // （没有地址栏也没有后退按钮）。
  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });

  if (serverError) {
    win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(errorPage(serverError)));
    return;
  }
  if (!serverReady) {
    win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(errorPage(`服务没起来（端口 ${PORT}）`)));
    return;
  }
  win.loadURL(`http://127.0.0.1:${PORT}/`);
}

// 错误页也必须是能看的页面。直接白屏的话，人只会觉得"这个 exe 是坏的"。
function errorPage(msg) {
  const esc = String(msg).replace(/[&<>]/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[m]));
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><title>起不来</title>
<style>body{margin:0;height:100vh;display:grid;place-items:center;background:#fff;color:#1d1d1f;
font:15px/1.6 -apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
.b{max-width:520px;padding:0 24px}.t{font-size:19px;font-weight:600;margin:0 0 10px}
.p{color:#6e6e73;margin:0 0 8px}.m{font-family:ui-monospace,Consolas,monospace;font-size:12.5px;
background:#f5f5f7;padding:10px 12px;border-radius:8px;word-break:break-all;color:#c62828}</style>
</head><body><div class="b"><p class="t">服务没起来</p>
<p class="p">这个工具靠一个本地 HTTP 服务在跑，服务没起就没有界面。</p>
<p class="m">${esc(msg)}</p>
<p class="p">常见原因：端口 ${PORT} 被别的程序占了。关掉占用的程序再打开一次。</p>
<p class="p">日志在同一目录的 logs/server.log。</p></div></body></html>`;
}

// 原生目录选择。这是 exe 版相对浏览器版最实在的一个改进：
// 手敲绝对路径是这个页面上最容易出错、也最没意义的一步。
ipcMain.handle('pick-dir', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: '选一个项目目录',
    properties: ['openDirectory'],
    buttonLabel: '就用这个',
  });
  if (r.canceled || !r.filePaths.length) return null;
  return r.filePaths[0];
});

// 打开日志所在目录（帮人自己去看）
ipcMain.handle('open-logs', () => {
  const dir = path.join(ROOT, 'logs');
  try { fs.mkdirSync(dir, { recursive: true }); } catch { /* 建不出来就让 shell 自己报 */ }
  shell.openPath(dir);
});
