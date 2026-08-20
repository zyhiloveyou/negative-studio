/* ============================================================================
 * 数学单测：合成 C-41 负片 → 自动分析 → 去色罩反转 → 验证还原正确性
 * 运行：node test/math.test.mjs
 * ========================================================================== */
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const NegPipeline = require('../js/pipeline.js');
const NegAuto = require('../js/autoconfig.js');

let failed = 0;
function assert(cond, msg) {
  if (cond) { console.log('  ✓ ' + msg); }
  else { failed++; console.error('  ✗ FAIL: ' + msg); }
}
function near(a, b, tol, msg) {
  assert(Math.abs(a - b) <= tol, `${msg} (got ${a.toFixed(4)}, want ${b.toFixed(4)} ±${tol})`);
}

// ---------- 合成负片 ----------
const W = 320, H = 320;
const TRUE_DMIN = [1.0, 0.5, 0.3];      // 橙色基色透射（色罩）
const K = [1.1, 1.25, 1.4];             // 三通道反差（蓝层最高，真实 C-41 密度范围 ≈1.1-1.4）
const border = 24;                      // 边框宽度（未曝光区域）

function sceneColor(x, y) {
  const px = (x - W / 2) / (W / 2), py = (y - H / 2) / (H / 2);
  if (Math.abs(py) < 0.25) return [clamp01(0.5 + px * 0.45), clamp01(0.5 + px * 0.45), clamp01(0.5 + px * 0.45)];
  if (px < -0.5) return [0.2, 0.05, 0.05];                 // 红块
  if (px > 0.5) return [0.05, 0.05, 0.2];                  // 蓝块
  if (py < -0.45) return [0.05, 0.2, 0.05];                // 绿块
  if (py > 0.45) return [0.7, 0.5, 0.4];                   // 肤色块
  return [0.35, 0.35, 0.35];                               // 中性灰块
}
function clamp01(x) { return x < 0 ? 0 : x > 1 ? 1 : x; }

let seed = 42;
function rand() { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; }

const neg = new Float32Array(W * H * 3);
for (let y = 0; y < H; y++) {
  for (let x = 0; x < W; x++) {
    const j = (y * W + x) * 3;
    const inBorder = x < border || y < border || x >= W - border || y >= H - border;
    const s = inBorder ? [0, 0, 0] : sceneColor(x, y);
    for (let c = 0; c < 3; c++) {
      const u = TRUE_DMIN[c] * Math.pow(10, -K[c] * s[c]);
      neg[j + c] = clamp01(u * (1 + (rand() - 0.5) * 0.02)); // 1% 噪声
    }
  }
}

console.log('\n[1] 自动分析（边框 Dmin / 灰点 / Dmax）');
// 合成场景为线性输入：指定 inGamma=1（真实扫描件由估计器自动估计）
const params = NegAuto.autoConfig(neg, W, H, { inGamma: 1 });
const dm = params.Dmin;
near(dm[0], TRUE_DMIN[0], 0.03, '恢复 Dmin.R');
near(dm[1], TRUE_DMIN[1], 0.03, '恢复 Dmin.G');
near(dm[2], TRUE_DMIN[2], 0.03, '恢复 Dmin.B');
assert(params._meta.grey !== null, '找到自动灰点');
console.log('  信息: Dmin=' + dm.map(v => v.toFixed(3)).join(',') +
  '  chanGamma=' + params.chanGamma.map(v => v.toFixed(3)).join(',') +
  '  wb=' + params.wb.map(v => v.toFixed(3)).join(','));

console.log('\n[2] 反转 + 去色罩结果');
const out = NegPipeline.processNegative(neg, W, H, { ...params, blackClip: 0.08 });

function sampleAt(ox, oy) {
  const x = Math.min(W - 1, Math.max(0, Math.round((ox + 1) / 2 * W)));
  const y = Math.min(H - 1, Math.max(0, Math.round((oy + 1) / 2 * H)));
  const j = (y * W + x) * 3;
  return [out[j], out[j + 1], out[j + 2]];
}
const luma = (p) => 0.2126 * p[0] + 0.7152 * p[1] + 0.0722 * p[2];

// 中心灰阶 0.5 应中性
const grey = sampleAt(0, 0);
assert(Math.max(grey[0], grey[1], grey[2]) - Math.min(grey[0], grey[1], grey[2]) < 0.03,
  `中性灰还原为中性 (RGB=${grey.map(v => v.toFixed(3)).join(',')})`);
near(luma(grey), Math.pow(0.5, 1 / 2.2), 0.12, '灰阶亮度接近显示编码预期');

// 亮度层级：黑 < 灰 < 白（px=±0.8 帧内，场景值 0.14 / 0.86）
// 注：0.14 是暗灰而非纯黑（印相曲线有阴影抬升，黑场由 blackClip 滑块裁切），
// 断言"明显暗于灰"即可；纯黑由边框断言覆盖。
const black = sampleAt(-0.8, 0), white = sampleAt(0.8, 0);
assert(luma(black) < 0.45, `黑端足够暗 (${luma(black).toFixed(3)})`);
assert(luma(white) > 0.8, `白端足够亮 (${luma(white).toFixed(3)})`);
assert(luma(black) < luma(grey) && luma(grey) < luma(white), '亮度单调：黑<灰<白');

// 彩色块方向性正确（注意场景生成顺序：px<-0.5 优先判定为红块）
const red = sampleAt(-0.75, 0.6), blue = sampleAt(0.75, 0.6), green = sampleAt(0, -0.6);
assert(red[0] > red[2], `红块 R>B (${red.map(v => v.toFixed(2)).join(',')})`);
assert(blue[2] > blue[0], `蓝块 B>R (${blue.map(v => v.toFixed(2)).join(',')})`);
assert(green[1] > green[0] && green[1] > green[2], `绿块 G 最高 (${green.map(v => v.toFixed(2)).join(',')})`);

// 边框（未曝光基色）→ 输出应为黑
const edge = sampleAt(-0.99, -0.99);
assert(luma(edge) < 0.05, `边框(基色)反转后接近黑 (${luma(edge).toFixed(3)})`);

console.log('\n[3] 手动灰点模式（吸管模拟）：取灰块位置做灰点');
{
  const gx = Math.round(W / 2), gy = Math.round(H / 2);
  const j = (gy * W + gx) * 3;
  const picked = [neg[j], neg[j + 1], neg[j + 2]];
  const dmin = params.Dmin;
  const dens = (u, d) => -Math.log10(Math.max(u, 1e-4) / d);
  const gd = [0, 1, 2].map(c => dens(picked[c], dmin[c]) * params.chanGamma[c]);
  const t = Math.min(...gd);
  const wb = gd.map(d => t / d);
  const p2 = { ...params, wb };
  const out2 = NegPipeline.processNegative(neg, W, H, p2);
  const jj = (gy * W + gx) * 3;
  const c = [out2[jj], out2[jj + 1], out2[jj + 2]];
  assert(Math.max(...c) - Math.min(...c) < 0.02,
    `手动灰点后灰块严格中性 (RGB=${c.map(v => v.toFixed(3)).join(',')})`);
}

console.log('\n[4] 无边框（已裁切）退化情况');
{
  const bw = border, bh = border;
  const inner = new Float32Array((W - 2 * bw) * (H - 2 * bh) * 3);
  for (let y = bh; y < H - bh; y++) for (let x = bw; x < W - bw; x++) {
    const s = ((y - bh) * (W - 2 * bw) + (x - bw)) * 3;
    const d = (y * W + x) * 3;
    inner[s] = neg[d]; inner[s + 1] = neg[d + 1]; inner[s + 2] = neg[d + 2];
  }
  const p3 = NegAuto.autoConfig(inner, W - 2 * bw, H - 2 * bh, { inGamma: 1 });
  assert(p3.Dmin !== null, '无边框时仍能生成参数（退化路径）');
  const out3 = NegPipeline.processNegative(inner, W - 2 * bw, H - 2 * bh, p3);
  const gx = Math.round((W - 2 * bw) / 2), gy = Math.round((H - 2 * bh) / 2);
  const jj = (gy * (W - 2 * bw) + gx) * 3;
  const c = [out3[jj], out3[jj + 1], out3[jj + 2]];
  console.log('  无边框灰块输出 RGB=' + c.map(v => v.toFixed(3)).join(','));
  // 退化情况（无边框时基色只能从帧内最亮处近似），偏色在所难免，用户可用吸管修正
  assert(Math.max(...c) - Math.min(...c) < 0.1, '无边框时灰块大致中性（允许轻微偏色）');
}

console.log(failed === 0 ? '\n全部通过 ✔' : `\n${failed} 项失败 ✘`);
process.exit(failed === 0 ? 0 : 1);
