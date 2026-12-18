#!/usr/bin/env node
// 打「双击安装」的安装包（NSIS），产物：dist/希孚之翼-Setup-v<版本>.exe
//
// 和 build-exe.mjs 的分工：
//   build-exe.mjs       → 便携版目录 dist/希孚之翼-win32-x64/（拷走就能用，解压即用）
//   本脚本              → 安装包 dist/希孚之翼-Setup-v<版本>.exe
//                         双击 → 选目录 → 拷文件 → 桌面/开始菜单快捷方式 → 卸载程序
//
// ── 为什么是 NSIS，不是 electron-builder ───────────────────────────
//
// 这个仓库是零依赖的（lockfile 那盏灯绿，靠的就是"没有 node_modules"）。
// electron-builder 会拉几百个 npm 包、还要下 winCodeSign 和 NSIS 运行时。
// NSIS 是唯一被广泛使用的免费安装器编译器里，**可以当外部工具用**的那个：
// 单个 makensis.exe + 语言文件 + 图标，不需要 npm，也不需要管理员权限。
// 本脚本不 add 任何依赖，只调用本机的 makensis.exe（和 build-exe 调 Electron 缓存是一个路数）。
//
// ── 安装包做了什么 ─────────────────────────────────────────────────
//
//   · 装到 $LOCALAPPDATA\Programs\希孚之翼（当前用户，不要管理员，不弹 UAC 的「管理员」）
//   · 桌面 + 开始菜单快捷方式
//   · 在「设置 → 应用」里登记（HKCU\...\Uninstall\XifuZhiyi），带卸载程序
//   · 结束页可以勾「运行 希孚之翼」
//   · 安装包里**只带一份 exe**（希孚之翼.exe）。便携版那个 electron.exe 硬链接别名不进包 ——
//     硬链接无法跨安装包保留，带进去就是两份 180MB。装完要英文别名可以自己
//     `mklink /H electron.exe 希孚之翼.exe`（docs/跑起来.md 里写了）。
//
// 用法：
//   node electron/build-installer.mjs
//   MAKENSIS=C:\path\to\makensis.exe node electron/build-installer.mjs
//
// 前提：先跑 node electron/build-exe.mjs（要用 dist 目录）；本机有 makensis.exe。
// 找不到 makensis 时会打印下载地址 —— NSIS 官方的 zip 绿色包解压即用，不用安装。

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { auditAppDir } from './audit-app.mjs';

const ROOT = path.join(import.meta.dirname, '..');
const APP_NAME = '希孚之翼';
const DIST = path.join(ROOT, 'dist');
const SRC = path.join(DIST, `${APP_NAME}-win32-x64`);
const OUT_FILE = path.join(DIST, `${APP_NAME}-Setup-v${JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version}.exe`);
const ICON = path.join(ROOT, 'electron', 'app.ico');
// 安装器里的两张图（都是 Figma 里的原画转的 BMP，NSIS 只认 BMP）：
//   installer-welcome.bmp  750×422  欢迎页整幅画（16:9 原比例，不裁）
//   installer-side.bmp     328×628  侧栏竖图（从同一张画里裁的一条，给「完成」页 / 卸载页用）
// 为什么欢迎页要自己写 Page custom 而不用 MUI 自带的欢迎页：
//   MUI 的欢迎图控件是写死的 164×314 竖条，一张 16:9 的画塞进去要么被裁掉大半、要么压扁。
//   自写一页就能把整幅画按原比例摆上去（见下面 WelcomePageCreate）。
const WELCOME_BMP = path.join(ROOT, 'electron', 'installer-welcome.bmp');
const SIDE_BMP = path.join(ROOT, 'electron', 'installer-side.bmp');
const VER = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

// ── 0) 找 makensis ────────────────────────────────────────────────
// 顺序：环境变量 → 本机约定位置 → PATH。找不到就说清怎么装，别让人猜。
function findMakensis() {
  const cands = [];
  if (process.env.MAKENSIS) cands.push(process.env.MAKENSIS);
  cands.push(path.join(os.homedir(), 'AppData', 'Local', 'xifu-build-tools', 'nsis', 'nsis-3.10', 'makensis.exe'));
  cands.push(path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'NSIS', 'makensis.exe'));
  cands.push(path.join(process.env.ProgramFiles || 'C:\\Program Files', 'NSIS', 'makensis.exe'));
  for (const c of cands) if (c && fs.existsSync(c)) return c;
  return null;
}
const makensis = findMakensis();
if (!makensis) {
  console.error(`找不到 makensis.exe。
NSIS 官方绿色包（解压即用，不用安装）：
  https://nsis.sourceforge.io/Download  →  NSIS 3.10 zip
解压到 C:\\Users\\<你>\\AppData\\Local\\xifu-build-tools\\nsis\\nsis-3.10\\
或者设置环境变量 MAKENSIS 指向 makensis.exe，再跑本脚本。`);
  process.exit(1);
}
console.log(`  makensis  ${makensis}`);

if (!fs.existsSync(path.join(SRC, `${APP_NAME}.exe`))) {
  console.error(`dist 里没有 ${APP_NAME}.exe —— 先跑 node electron/build-exe.mjs 产出便携目录。`);
  process.exit(1);
}

// ── 1) 清掉"跑过自测"留下的 logs / runs ──────────────────────────
// 2026-12-17 踩过：打包后跑 electron/selftest.mjs，server 把 logs/.dev-token
// 和 server.log（里面是绝对路径）写进 resources/app/logs，随后被压进 zip 发出去。
// 在包里跑 bin/selftest.mjs 还会留下 runs/（红队/可靠性的 report.json，同样带绝对路径）。
// 安装包照同一目录走，所以这里先扫一遍，有就删 —— 打包产物必须只有该有的东西。
for (const junk of ['resources/app/logs', 'resources/app/runs', 'resources/app/out', 'resources/app/dist', 'debug.log']) {
  const p = path.join(SRC, junk);
  if (fs.existsSync(p)) {
    fs.rmSync(p, { recursive: true, force: true });
    console.log(`  清理打包残留：${junk}`);
  }
}

// ── 1.5) 编译前再审计一次 ─────────────────────────────────────────
// 清完 logs 之后、进 makensis 之前：只要 resources/app 里还有 key 文件 /
// 本机绝对路径 / 用户名，就不许往下压包 —— 安装包是拷给别人用的。
{
  const audit = auditAppDir(path.join(SRC, 'resources', 'app'));
  if (!audit.ok) {
    console.error(`\n  打包中止：resources/app 里有不该发出去的东西（${audit.problems.length} 条）`);
    for (const x of audit.problems) console.error('    · ' + x);
    console.error('  修掉再打。审计规则在 electron/audit-app.mjs。');
    process.exit(1);
  }
  console.log(`  审计  ${audit.files} 个文件，没有 key / 日志 / 本机路径`);
}

// ── 2) 写 .nsi 脚本到临时目录 ───────────────────────────────────
// 不用模板串：NSIS 的变量写作 ${VAR}，在 JS 模板串里会被当成插值吃掉。
const L = (s) => s;   // 仅为了下面阅读时一眼看出是「行」
const nsiLines = [
  'Unicode true',
  `!define APP_NAME "${APP_NAME}"`,
  `!define APP_VERSION "${VER}"`,
  `!define OUT_FILE "${OUT_FILE}"`,
  `!define SRC_DIR "${SRC}"`,
  `!define ICON "${ICON}"`,
  `!define WELCOME_BMP "${WELCOME_BMP}"`,
  `!define SIDE_BMP "${SIDE_BMP}"`,

  'Name "${APP_NAME}"',
  'Caption "安装 ${APP_NAME}"',
  'OutFile "${OUT_FILE}"',
  // 当前用户级安装：不用管理员，不弹 UAC 的「管理员」提示。
  // 装进 Program Files 才是要管理员的那种做法；这是自用工具，LOCALAPPDATA 足够。
  'InstallDir "$LOCALAPPDATA\\Programs\\${APP_NAME}"',
  'InstallDirRegKey HKCU "Software\\XifuZhiyi" "InstallDir"',
  'RequestExecutionLevel user',
  'Icon "${ICON}"',
  'UninstallIcon "${ICON}"',
  'BrandingText "希孚之翼 v${APP_VERSION}"',

  // 文件属性里的版本信息（右键属性 → 详细信息）
  'VIProductVersion "${APP_VERSION}.0"',
  'VIAddVersionKey /LANG=2052 "ProductName" "希孚之翼"',
  'VIAddVersionKey /LANG=2052 "FileDescription" "希孚之翼 安装程序"',
  'VIAddVersionKey /LANG=2052 "FileVersion" "${APP_VERSION}"',
  'VIAddVersionKey /LANG=2052 "ProductVersion" "${APP_VERSION}"',
  'VIAddVersionKey /LANG=2052 "LegalCopyright" "© 2026 panyiqi · github.com/chickenboy-jyc/dsh-agent"',

  // 安装包体积大头是 180MB 的 Electron exe，LZMA 比默认 zlib 小一截。
  // 顺序有讲究：SetCompressorDictSize 必须在 SetCompressor /SOLID lzma 之后，
  // 放在前面会报 warning 8026「compressor is not set to LZMA」并被忽略。
  'SetCompressor /SOLID lzma',
  'SetCompressorDictSize 64',

  '!include "MUI2.nsh"',
  '!include "LogicLib.nsh"',
  '!include "nsDialogs.nsh"',
  '!define MUI_ABORTWARNING',
  '!define MUI_ICON "${ICON}"',
  '!define MUI_UNICON "${ICON}"',
  // 完成页 / 卸载页的竖条图（MUI 的侧栏控件只有 164×314 这一种尺寸，这里给 2 倍图让它缩）
  '!define MUI_WELCOMEFINISHPAGE_BITMAP "${SIDE_BMP}"',
  '!define MUI_UNWELCOMEFINISHPAGE_BITMAP "${SIDE_BMP}"',
  '!define MUI_FINISHPAGE_TITLE "希孚之翼 装好了"',
  '!define MUI_FINISHPAGE_TEXT "双击桌面或开始菜单里的「希孚之翼」就能用。$\\r$\\n$\\r$\\n卸载：设置 → 应用 → 希孚之翼 → 卸载。"',
  '!define MUI_FINISHPAGE_RUN "$INSTDIR\\希孚之翼.exe"',
  '!define MUI_FINISHPAGE_RUN_TEXT "现在就运行 希孚之翼"',

  // 欢迎页：自写的一页（整幅 16:9 原画，MUI 自带那页放不下见文件头 WELCOME_BMP 注释）
  'Page custom WelcomePageCreate WelcomePageLeave',
  '!insertmacro MUI_PAGE_DIRECTORY',
  '!insertmacro MUI_PAGE_INSTFILES',
  '!insertmacro MUI_PAGE_FINISH',
  '!insertmacro MUI_UNPAGE_CONFIRM',
  '!insertmacro MUI_UNPAGE_INSTFILES',
  '!insertmacro MUI_LANGUAGE "SimpChinese"',

  // ── 欢迎页的两个回调 ──
  // 2026-12-18 用户反馈「安装的图片被裁剪了」：第一版写死 ${NSD_CreateBitmap} 0 0 300u 130u
  // 配 ${NSD_SetImage}。两处都错了：
  //   ① NSD_SetImage 是 BM_SETIMAGE，位图不缩放：750×422 的原图塞进控件只露出左上角；
  //   ② 300u×130u 折成像素不是 16:9，CJK 字体 / 高 DPI 下 u 的像素值还会变。
  // 现在改成：运行时 GetClientRect 拿客户区真实像素 → 按原图 750×422 等比算最大矩形、居中 →
  // NSD_SetStretchedImage（RESIZETOFIT）让位图缩到控件尺寸。控件比例 = 图比例，不变形。
  'Var WelcomeDlg',
  'Var WelcomeImg',
  'Var WelcomeImgHandle',
  'Var WelcomeCW',
  'Var WelcomeCH',
  'Var WelcomeIW',
  'Var WelcomeIH',
  'Var WelcomeIX',
  'Var WelcomeIY',
  'Function WelcomePageCreate',
  // 不要 MUI_HEADER_TEXT：整页就是这幅画。加了页头会占掉一截高度，图就只剩窄窄一条。
  '  nsDialogs::Create 1018',
  '  Pop $WelcomeDlg',
  '  ${If} $WelcomeDlg == error',
  '    Abort',
  '  ${EndIf}',
  '  InitPluginsDir',
  '  File /oname=$PLUGINSDIR\\welcome.bmp "${WELCOME_BMP}"',
  '  System::Call "user32::GetClientRect(p $WelcomeDlg, @r1) i .r0"',
  '  System::Call "*$1(i .r2, i .r3, i .r4, i .r5)"',
  '  IntOp $WelcomeCW $4 - $2',
  '  IntOp $WelcomeCH $5 - $3',
  // 先按高度算宽（图 750×422）。比客户区还宽 → 反过来按宽度算高。
  '  IntOp $WelcomeIW $WelcomeCH * 750',
  '  IntOp $WelcomeIW $WelcomeIW / 422',
  '  ${If} $WelcomeIW > $WelcomeCW',
  '    StrCpy $WelcomeIW $WelcomeCW',
  '    IntOp $WelcomeIH $WelcomeCW * 422',
  '    IntOp $WelcomeIH $WelcomeIH / 750',
  '  ${Else}',
  '    StrCpy $WelcomeIH $WelcomeCH',
  '  ${EndIf}',
  '  IntOp $WelcomeIX $WelcomeCW - $WelcomeIW',
  '  IntOp $WelcomeIX $WelcomeIX / 2',
  '  IntOp $WelcomeIY $WelcomeCH - $WelcomeIH',
  '  IntOp $WelcomeIY $WelcomeIY / 2',
  '  ${NSD_CreateBitmap} $WelcomeIX $WelcomeIY $WelcomeIW $WelcomeIH ""',
  '  Pop $WelcomeImg',
  '  ${NSD_SetStretchedImage} $WelcomeImg "$PLUGINSDIR\\welcome.bmp" $WelcomeImgHandle',
  '  nsDialogs::Show',
  'FunctionEnd',
  'Function WelcomePageLeave',
  'FunctionEnd',

  'Section "希孚之翼（主程序）" SecMain',
  '  SectionIn RO',
  '  SetShellVarContext current',
  '  SetOutPath "$INSTDIR"',
  // /x electron.exe：便携目录里那个英文别名是硬链接，安装包里带两份就是 360MB。
  // 只装主名一份，省 180MB。
  '  File /r /x "electron.exe" "${SRC_DIR}\\*.*"',

  // 卸载程序 + 目录登记
  '  WriteUninstaller "$INSTDIR\\uninstall.exe"',
  '  WriteRegStr HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\XifuZhiyi" "DisplayName" "希孚之翼"',
  '  WriteRegStr HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\XifuZhiyi" "DisplayVersion" "${APP_VERSION}"',
  '  WriteRegStr HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\XifuZhiyi" "Publisher" "希孚之翼"',
  '  WriteRegStr HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\XifuZhiyi" "DisplayIcon" "$INSTDIR\\app.ico"',
  '  WriteRegStr HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\XifuZhiyi" "InstallLocation" "$INSTDIR"',
  '  WriteRegStr HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\XifuZhiyi" "UninstallString" "$\\"$INSTDIR\\uninstall.exe$\\""',
  '  WriteRegDWORD HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\XifuZhiyi" "NoModify" 1',
  '  WriteRegDWORD HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\XifuZhiyi" "NoRepair" 1',
  '  WriteRegStr HKCU "Software\\XifuZhiyi" "InstallDir" "$INSTDIR"',

  // 快捷方式：桌面 + 开始菜单（当前用户）
  '  CreateShortCut "$DESKTOP\\希孚之翼.lnk" "$INSTDIR\\希孚之翼.exe" "" "$INSTDIR\\app.ico" 0',
  '  CreateDirectory "$SMPROGRAMS\\希孚之翼"',
  '  CreateShortCut "$SMPROGRAMS\\希孚之翼\\希孚之翼.lnk" "$INSTDIR\\希孚之翼.exe" "" "$INSTDIR\\app.ico" 0',
  '  CreateShortCut "$SMPROGRAMS\\希孚之翼\\卸载 希孚之翼.lnk" "$INSTDIR\\uninstall.exe" "" "$INSTDIR\\app.ico" 0',
  'SectionEnd',

  'Section "Uninstall"',
  '  SetShellVarContext current',
  '  Delete "$DESKTOP\\希孚之翼.lnk"',
  '  RMDir /r "$SMPROGRAMS\\希孚之翼"',
  '  DeleteRegKey HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\XifuZhiyi"',
  '  DeleteRegKey HKCU "Software\\XifuZhiyi"',
  '  RMDir /r "$INSTDIR"',
  'SectionEnd',
];
const nsi = nsiLines.join('\r\n') + '\r\n';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xifu-nsi-'));
const nsiFile = path.join(tmpDir, 'installer.nsi');
// 必须带 UTF-8 BOM：`Unicode true` 的 makensis 3.x 遇到无 BOM 的 UTF-8 会直接
// 「Bad text encoding」罢工（2026-12-17 首次编译就栽在第 29 行那句中文 Caption 上）。
// 无 BOM 时 NSIS 按系统 ANSI 代码页(GBK)读，中文全成乱码字节，解析失败。
fs.writeFileSync(nsiFile, '\uFEFF' + nsi, 'utf8');
// 调试用：XIFU_NSI_KEEP=<路径> 可以留一份 .nsi 副本（排查 makensis 报错时看它）
if (process.env.XIFU_NSI_KEEP) fs.copyFileSync(nsiFile, process.env.XIFU_NSI_KEEP);

// ── 3) 编译 ─────────────────────────────────────────────────────
console.log(`  打包 ${path.basename(OUT_FILE)}（solid LZMA，要几十秒）…`);
try {
  execFileSync(makensis, ['/V2', nsiFile], { stdio: 'inherit', timeout: 600000, cwd: ROOT });
} catch (e) {
  console.error(`makensis 失败（exit ${e.status}）：见上面的报错行。`);
  console.error(`.nsi 留在：${nsiFile}`);
  process.exit(1);
}

const st = fs.statSync(OUT_FILE);
console.log(`\n  完成  ${OUT_FILE}`);
console.log(`  体积  ${(st.size / 1024 / 1024).toFixed(1)} MB`);
console.log(`  双击  → 选目录 → 装完桌面/开始菜单有快捷方式 → 设置→应用 里能卸载`);
process.exit(0);
