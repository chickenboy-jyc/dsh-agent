// 生成应用图标：从 electron/icon-master.png（512×512 已去外框的母版）派生
//   electron/app.png   256×256 圆角（透明四角）—— 窗口图标 / 页面用
//   electron/app.ico   256×256（内嵌 PNG）—— 安装包 / 快捷方式 / exe 旁边那份
//   web/icon.png       128×128 圆角 —— 网页顶栏 logo + favicon
//
// 母版从哪来：用户给的截图（1254×1254）裁掉外框（亮线 + 外面那圈深色留白）后缩成 512。
// 裁框是量出来的，写在脚本下方 CROP 注释里 —— 要重裁，改那四个数就行。
//
// 为什么值得写这个：任务栏和标题栏上的默认 Electron 图标是"一个原子模型"，
// 和这个工具毫无关系；而且在一排窗口里根本认不出来哪个是自己的。
// 图标不影响查得准不准，但影响"这个 exe 是不是个正经东西"。
//
// 做法：PowerShell + System.Drawing 画（Windows 自带 .NET，不需要任何依赖），
// 再手工包成 ICO。ICO 从 Vista 起支持直接内嵌 PNG，所以不用写 BMP 那一套。

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const HERE = import.meta.dirname;
const ROOT = path.join(HERE, '..');
const MASTER = path.join(HERE, 'icon-master.png');
const PNG = path.join(HERE, 'app.png');
const ICO = path.join(HERE, 'app.ico');
const WEB_PNG = path.join(ROOT, 'web', 'icon.png');

// 母版裁剪框（相对源图 1254×1254）：源图左/右/上各有一条 2px 亮线当边框
// （x≈59-60、x≈1193-1194、y≈44-45），亮线外还有 ~50px 深色留白；内容底边 y≈1160。
// 往里踩 10px、底边收到 1159，取 1113×1113 正方形 —— 四条边都是画面，没有框线。
export const CROP = { x: 70, y: 47, size: 1113, srcSize: 1254 };

if (!fs.existsSync(MASTER)) {
  console.error(`缺母版：${MASTER}`);
  console.error('母版是从截图裁外框来的（见脚本里 CROP 注释），裁好 512×512 放进去，或重新裁一张。');
  console.error('它不入库的话图标就没法重生成 —— 这行字就是提醒别把它删了。');
  process.exit(1);
}

const esc = (s) => s.replace(/'/g, "''").replace(/\\/g, '/');
const draw = (size, out, radius) => `
$S = ${size}
$bmp = New-Object System.Drawing.Bitmap($S, $S)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
$g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
$g.Clear([System.Drawing.Color]::Transparent)
$r = ${radius}
$d = $r * 2   # AddArc 的宽高是外接椭圆直径，不是半径 —— 传 $r 的话圆角只有一半大
$path = New-Object System.Drawing.Drawing2D.GraphicsPath
$path.AddArc(0, 0, $d, $d, 180, 90)
$path.AddArc($S - $d, 0, $d, $d, 270, 90)
$path.AddArc($S - $d, $S - $d, $d, $d, 0, 90)
$path.AddArc(0, $S - $d, $d, $d, 90, 90)
$path.CloseFigure()
$g.SetClip($path)
$master = [System.Drawing.Image]::FromFile('${esc(MASTER)}')
$g.DrawImage($master, 0, 0, $S, $S)
$master.Dispose()
$g.ResetClip()
$g.Dispose()
$bmp.Save('${esc(out)}', [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()
`;

const ps = `
Add-Type -AssemblyName System.Drawing
${draw(256, PNG, 56)}
${draw(128, WEB_PNG, 28)}
`;
execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
  stdio: ['ignore', 'inherit', 'pipe'], timeout: 120000,
});

const png = fs.readFileSync(PNG);
if (png.length < 100) throw new Error('PNG 没画出来');
if (!fs.existsSync(WEB_PNG)) throw new Error('web/icon.png 没画出来');

// ICO：6 字节目录头 + 16 字节条目 + PNG 本体
const header = Buffer.alloc(6);
header.writeUInt16LE(0, 0);   // reserved
header.writeUInt16LE(1, 2);   // type = icon
header.writeUInt16LE(1, 4);   // 只有一张图

const entry = Buffer.alloc(16);
entry.writeUInt8(0, 0);       // 宽度 0 = 256
entry.writeUInt8(0, 1);       // 高度 0 = 256
entry.writeUInt8(0, 2);       // 调色板数
entry.writeUInt8(0, 3);       // reserved
entry.writeUInt16LE(1, 4);    // color planes
entry.writeUInt16LE(32, 6);   // bits per pixel
entry.writeUInt32LE(png.length, 8);
entry.writeUInt32LE(22, 12);  // 数据偏移 = 6 + 16

fs.writeFileSync(ICO, Buffer.concat([header, entry, png]));
console.log(`图标已生成：app.png ${Math.round(fs.statSync(PNG).size / 1024)} KB · app.ico ${Math.round(fs.statSync(ICO).size / 1024)} KB · web/icon.png ${Math.round(fs.statSync(WEB_PNG).size / 1024)} KB`);
