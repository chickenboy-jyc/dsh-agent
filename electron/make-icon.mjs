// 生成应用图标：一个绿色圆角方块 + 白色对勾，和页面顶栏那个标记同一套语言。
//
// 为什么值得写这个：任务栏和标题栏上的默认 Electron 图标是"一个原子模型"，
// 和这个工具毫无关系；而且在一排窗口里根本认不出来哪个是自己的。
// 图标不影响查得准不准，但影响"这个 exe 是不是个正经东西"。
//
// 做法：PowerShell + System.Drawing 画 256×256 PNG（Windows 自带 .NET，不需要任何依赖），
// 再手工包成 ICO。ICO 从 Vista 起支持直接内嵌 PNG，所以不用写 BMP 那一套。

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const HERE = import.meta.dirname;
const PNG = path.join(HERE, 'app.png');
const ICO = path.join(HERE, 'app.ico');

const ps = `
Add-Type -AssemblyName System.Drawing
$S = 256
$bmp = New-Object System.Drawing.Bitmap($S, $S)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$g.Clear([System.Drawing.Color]::Transparent)

# 圆角方块（macOS 那种圆角比例：边长 22%）
$pad = 18
$r = 54
$w = $S - $pad * 2
$path = New-Object System.Drawing.Drawing2D.GraphicsPath
$path.AddArc($pad, $pad, $r, $r, 180, 90)
$path.AddArc($pad + $w - $r, $pad, $r, $r, 270, 90)
$path.AddArc($pad + $w - $r, $pad + $w - $r, $r, $r, 0, 90)
$path.AddArc($pad, $pad + $w - $r, $r, $r, 90, 90)
$path.CloseFigure()

$c1 = [System.Drawing.Color]::FromArgb(255, 32, 148, 84)
$c2 = [System.Drawing.Color]::FromArgb(255, 22, 108, 62)
$brush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
  (New-Object System.Drawing.Point($pad, $pad)),
  (New-Object System.Drawing.Point(($pad + $w), ($pad + $w))),
  $c1, $c2)
$g.FillPath($brush, $path)

# 对勾
$pen = New-Object System.Drawing.Pen([System.Drawing.Color]::White, 26)
$pen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
$pen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
$pen.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round
$pts = @(
  (New-Object System.Drawing.PointF(78, 132)),
  (New-Object System.Drawing.PointF(116, 170)),
  (New-Object System.Drawing.PointF(182, 92))
)
$g.DrawLines($pen, [System.Drawing.PointF[]]$pts)

$g.Dispose()
$bmp.Save('${PNG.replace(/\\/g, '/').replace(/'/g, "''")}', [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()
`;

execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
  stdio: ['ignore', 'inherit', 'pipe'], timeout: 120000,
});

const png = fs.readFileSync(PNG);
if (png.length < 100) throw new Error('PNG 没画出来');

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
console.log(`图标已生成 ${ICO}（${Math.round(fs.statSync(ICO).size / 1024)} KB）`);
