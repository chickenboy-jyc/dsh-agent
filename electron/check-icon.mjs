// 读 PNG 像素做统计。零依赖（zlib 是 Node 自带的）。
//
// 为什么不用看图：这个环境里我看不到图。而"图标画对了没有"是可以量出来的：
// 圆角切掉了多少、是不是满幅画面（不是一条边框）、颜色是不是有内容。
// 编不过就用数字，不猜。

import fs from 'node:fs';
import zlib from 'node:zlib';

function decodePng(buf) {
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
let opaque = 0, trans = 0, colorful = 0;
const hues = new Set();
for (let i = 0; i < data.length; i += channels) {
  const a = channels === 4 ? data[i + 3] : 255;
  if (a < 20) { trans++; continue; }
  opaque++;
  const [r, g, b] = [data[i], data[i + 1], data[i + 2]];
  if (Math.max(r, g, b) - Math.min(r, g, b) > 40) colorful++;
  hues.add(`${r >> 5},${g >> 5},${b >> 5}`);
}
const total = opaque + trans;
const at = (x, y) => {
  const i = (y * w + x) * channels;
  return [data[i], data[i + 1], data[i + 2], channels === 4 ? data[i + 3] : 255];
};
const pct = (n, d) => (n / d * 100).toFixed(1) + '%';

console.log(`尺寸      ${w}×${h}  ${channels} 通道`);
console.log(`不透明    ${pct(opaque, total)}   透明 ${pct(trans, total)}（圆角切掉的）`);
console.log(`彩色像素  ${pct(colorful, opaque)}   粗色阶 ${hues.size} 种`);
console.log(`中心      rgba(${at(w >> 1, h >> 1).join(',')})`);
console.log(`四角      ${at(1, 1)[3] < 20 ? '透明（圆角正常）' : '不透明（圆角没切掉）'}`);

// 结论：这几条不过就是画错了，别靠眼睛。
// 透明占比按几何算：满幅圆角方块 r=0.22S 时切掉 ≈(1-π/4)·r²·4/S² ≈ 4.2%，
// 给 2%–9% 的区间；有留白（旧版那种 pad=18 的圆角方块）会到 30% 左右 ——
// 旧版那条 20%–40% 的区间是给留白版写的，满幅版要另算，不能拿旧尺子量新图。
const opaquePct = opaque / total;
const ok = trans / total > 0.02 && trans / total < 0.09
  && hues.size > 12
  && at(1, 1)[3] < 20 && at(w - 2, 1)[3] < 20 && at(1, h - 2)[3] < 20 && at(w - 2, h - 2)[3] < 20
  && opaquePct > 0.9;
console.log('');
console.log(ok ? '看起来对：满幅画面、圆角切了、颜色有内容' : '不对：哪一项不满足看上面几行');
process.exit(ok ? 0 : 1);
