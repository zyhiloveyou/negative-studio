/* ============================================================================
 * gen-demo.mjs — 生成一张合成的 C-41 负片演示图（纯 node，无依赖）
 * 场景：灰阶条 + 中性灰块 + 彩块 + 渐变天空，外包橙色基色边框（色罩）
 * 用法：node scripts/gen-demo.mjs [输出路径]
 * ========================================================================== */
import zlib from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';

const W = 720, H = 480, BORDER = 40;
const DMIN = [1.0, 0.48, 0.27];   // 基色透射（橙色色罩）
const K = [0.9, 1.0, 1.12];       // 通道反差
const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);

// 场景：假想一张"照片"
function scene(x, y) {
  const nx = (x - W / 2) / (W / 2), ny = (y - H / 2) / (H / 2);
  // 天空渐变（上半）
  if (ny < -0.1) {
    const t = clamp01((-ny - 0.1) / 0.9);
    return [0.25 + 0.55 * t, 0.32 + 0.6 * t, 0.45 + 0.5 * t];
  }
  // 下半：地面 + 色块 + 灰阶
  if (Math.abs(nx) < 0.08 && ny > 0.35) {
    // 灰阶条（暗→亮，从左到右）
    const t = (nx + 0.08) / 0.16;
    return [t * 0.85 + 0.05, t * 0.85 + 0.05, t * 0.85 + 0.05];
  }
  if (ny > 0.05) {
    // 地面
    return [0.38, 0.33, 0.22];
  }
  return [0.55, 0.5, 0.4]; // 中性灰块（中央）
}

function main() {
  const outPath = process.argv[2] || path.join('demo', 'negative-demo.png');
  const raw = Buffer.alloc(H * (1 + W * 3));
  for (let y = 0; y < H; y++) {
    const row = y * (1 + W * 3);
    raw[row] = 0; // filter none
    for (let x = 0; x < W; x++) {
      const inBorder = x < BORDER || y < BORDER || x >= W - BORDER || y >= H - BORDER;
      const s = inBorder ? [0, 0, 0] : scene(x, y);
      for (let c = 0; c < 3; c++) {
        const u = DMIN[c] * Math.pow(10, -K[c] * s[c]);
        raw[row + 1 + (x * 3 + c)] = Math.round(clamp01(u) * 255);
      }
    }
  }
  const png = encodePNG(W, H, raw);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, png);
  console.log('written:', outPath, png.length, 'bytes');
}

/* ---------- 最小 PNG 编码器 ---------- */
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function encodePNG(w, h, raw) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 2; // 8-bit, RGB
  const idat = zlib.deflateSync(raw, { level: 6 });
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}

main();
