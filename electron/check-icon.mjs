// 读 PNG 像素做统计。零依赖（zlib 是 Node 自带的）。
//
// 为什么不用看图：这个环境里我看不到图。而"图标画对了没有"是可以量出来的：
// 圆角切掉了多少、绿色占多少、白色（对勾）占多少、中心是什么颜色。
// 编不过就用数字，不猜。

import fs from 'node:fs';
import zlib from 'node:zlib';

export function decodePng(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('不是 PNG');
  let off = 8;
  let w = 0, h = 0, depth = 0, color = 0;
  const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      w = data.readUInt32BE(0); h = data.readUInt32BE(4);
      depth = data[8]; color = data[9];
      if (depth !== 8) throw new Error(`只支持 8 位，这个图是 ${depth} 位`);
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const channels = color === 6 ? 4 : color === 2 ? 3 : color === 0 ? 1 : 0;
  if (!channels) throw new Error(`不支持的 colorType ${color}（要 RGB/RGBA/灰度）`);

  const stride = w * channels;
  const out = Buffer.alloc(h * stride);
  let p = 0;
  for (let y = 0; y < h; y++) {
    const filter = raw[p++];
    const line = raw.subarray(p, p + stride); p += stride;
    const cur = out.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? out.subarray((y - 1) * stride, y * stride) : null;
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? cur[x - channels] : 0;
      const b = prev ? prev[x] : 0;
      const c = (prev && x >= channels) ? prev[x - channels] : 0;
      let v = line[x];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) {
        const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
        v += (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c);
      }
      cur[x] = v & 0xff;
    }
  }
  return { w, h, channels, data: out };
}

const file = process.argv[2];
if (!file) { console.log('用法: node check-icon.mjs <png>'); process.exit(1); }

const { w, h, channels, data } = decodePng(fs.readFileSync(file));
let opaque = 0, trans = 0, green = 0, white = 0, other = 0;
for (let i = 0; i < data.length; i += channels) {
  const a = channels === 4 ? data[i + 3] : 255;
  if (a < 20) { trans++; continue; }
  opaque++;
  const [r, g, b] = [data[i], data[i + 1], data[i + 2]];
  if (r > 200 && g > 200 && b > 200) white++;
  else if (g > r && g > b) green++;
  else other++;
}
const total = opaque + trans;
const at = (x, y) => {
  const i = (y * w + x) * channels;
  return [data[i], data[i + 1], data[i + 2], channels === 4 ? data[i + 3] : 255];
};
const pct = (n, d) => (n / d * 100).toFixed(1) + '%';

console.log(`尺寸      ${w}×${h}  ${channels} 通道`);
console.log(`不透明    ${pct(opaque, total)}   透明 ${pct(trans, total)}（圆角切掉的）`);
console.log(`绿        ${pct(green, opaque)}   白 ${pct(white, opaque)}   其它 ${pct(other, opaque)}`);
console.log(`中心      rgba(${at(w >> 1, h >> 1).join(',')})`);
console.log(`四角      ${at(2, 2)[3] < 20 ? '透明（圆角正常）' : '不透明（圆角没切掉）'}`);
// 取样点要落在线段上，不能随便取中心 —— 中心正好是两段线之间的空隙，取到的是底色。
// 线段从 (0.30w, 0.52h) 到 (0.45w, 0.66h)，中点 ≈ (0.375w, 0.59h)。
const onStroke = at(Math.round(w * 0.375), Math.round(h * 0.59));
console.log(`对勾处    rgba(${onStroke.join(',')})  ← 应该是白`);

// 结论：这几条不过就是画错了，别靠眼睛
//
// 透明占比的合理区间是**按几何算出来的**，不是拍的：
// 边距 18（两侧共 36）、圆角 54 的圆角方块，面积 ≈ (256-36)² - (4-π)·54² ≈ 45897，
// 占 256² 的 70% —— 所以透明应该在 30% 左右。第一版把上限定成 20%，
// 于是画得完全正常的图被判"比例不合理"。判据写窄了会误伤，这一条记在这。
const ok = trans > total * 0.2 && trans < total * 0.4
  && green > opaque * 0.7 && white > opaque * 0.03 && white < opaque * 0.25
  && onStroke[0] > 200 && onStroke[1] > 200 && onStroke[2] > 200;
console.log('');
console.log(ok ? '看起来对：圆角切了、绿色为主、对勾是白的' : '不对：哪一项不满足看上面几行');
process.exit(ok ? 0 : 1);
