// 打包产物审计：这个目录是要拷给别人用的，**里面不许有我的东西**。
//
// 2026-12-17 踩到两个真事，都不是假想：
//   1. dist 里跑过一遍自测之后，resources/app/logs/electron.log 被写进去了 ——
//      日志里是本机的绝对路径（C:\Users\<我>\...）。安装包当时没清，就发出去了。
//   2. 红队报告的 hint / keyFrom 里写了 key 文件的绝对路径，报告发给别人 = 交出用户名。
//
// 所以打包脚本最后要跑这一遍：发现问题就让打包失败（退出码非 0），而不是"提醒一下"。
// 提醒在这个位置上没意义 —— 没人会在意一条被刷过去的黄字。
//
// 查三样：
//   A. 文件/目录名：key 文件、.env、凭证、.dev-token、日志、runs / dist / .git、改代码时的 .bak
//   B. 文本内容：sk- 形态的密钥字面量、本机用户名 / 家目录路径
//   C. 二进制文件只查名字，不查内容（exe/图片里什么都有可能）

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const FORBIDDEN_FILE = [
  /^redteam-keys\.json$/i,          // 红队选招模型用的 key
  /\.credentials\.ya?ml$/i,         // ~/.dsh 那类凭证
  /^\.env(\..+)?$/i,                // 环境变量文件
  /^\.dev-token$/i,                 // 开发令牌（self-check 页面的门令牌）
  /\.bak\d?(-|$)/i,                 // 改代码时的备份
  /\.log$/i,                        // 日志里全是本机路径
];
const FORBIDDEN_DIR = new Set(['logs', 'runs', 'dist', 'out', '.git', 'node_modules', '.workbuddy', '.dsh']);
const BINARY_EXT = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.ico', '.exe', '.dll', '.pak', '.bin', '.zip', '.msi', '.pdf', '.icns', '.woff', '.woff2', '.ttf', '.onnx', '.node']);

// 「看起来像密钥」的字面量：sk- 前缀 + 20 位以上（和 checkup 里那条硬编码密钥的判据同一个口径）。
const SECRET_LITERAL = /\bsk-[A-Za-z0-9_-]{20,}\b/;

export function auditAppDir(appDir, { home = os.homedir() } = {}) {
  const problems = [];
  const userName = path.basename(home);
  if (!fs.existsSync(appDir)) return { ok: false, problems: [`打包目录不存在：${appDir}`], files: 0 };

  let files = 0;
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir)) {
      const p = path.join(dir, name);
      const rel = path.relative(appDir, p).split(path.sep).join('/');
      let st;
      try { st = fs.statSync(p); } catch { continue; }
      if (st.isDirectory()) {
        if (FORBIDDEN_DIR.has(name)) { problems.push(`不许打的目录：${rel}/`); continue; }
        walk(p);
        continue;
      }
      files++;
      if (FORBIDDEN_FILE.some((re) => re.test(name))) { problems.push(`不许打的文件：${rel}`); continue; }
      if (BINARY_EXT.has(path.extname(name).toLowerCase()) || st.size > 800 * 1024) continue;
      let text;
      try { text = fs.readFileSync(p, 'utf8'); } catch { continue; }
      const sm = text.match(SECRET_LITERAL);
      if (sm) problems.push(`疑似密钥字面量：${rel} —— ${sm[0].slice(0, 12)}…（${sm[0].length} 位）`);
      if (userName && userName.length >= 4 && text.includes(userName)) problems.push(`含本机用户名「${userName}」：${rel}`);
      if (text.includes(home)) problems.push(`含本机家目录路径：${rel}`);
    }
  };
  walk(appDir);
  return { ok: problems.length === 0, problems, files };
}

// 直接跑：node electron/audit-app.mjs <目录>
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = process.argv[2];
  if (!dir) { console.error('用法：node electron/audit-app.mjs <打包出来的 resources/app 目录>'); process.exit(64); }
  const r = auditAppDir(path.resolve(dir));
  if (r.ok) { console.log(`  审计通过：${r.files} 个文件，没有 key / 日志 / 本机路径`); process.exit(0); }
  console.error(`  审计没过（${r.problems.length} 条）：`);
  for (const x of r.problems) console.error('    · ' + x);
  process.exit(1);
}
