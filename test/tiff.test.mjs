/* ============================================================================
 * TIFF 解码器单测
 * 1. 真实尼康扫描件（8-bit RGB 无压缩，双页）
 * 2. 合成样本：16-bit 无压缩 / 8-bit LZW / PackBits / 灰度 / Predictor=2
 * 3. 大端序 MM
 * 运行：node test/tiff.test.mjs
 * ========================================================================== */
import fs from 'node:fs';
import zlib from 'node:zlib';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const NegTiff = require('../js/tiff.js');

let failed = 0;
function assert(cond, msg) {
  if (cond) console.log('  ✓ ' + msg);
  else { failed++; console.error('  ✗ FAIL: ' + msg); }
}
function near(a, b, tol, msg) {
  assert(Math.abs(a - b) <= tol, `${msg} (got ${a.toFixed(4)}, want ${b.toFixed(4)})`);
}

/* ---------- 最小 TIFF 写入器（测试用） ---------- */
function crc32(buf) { /* PNG 不需要；TIFF 无 CRC */ return 0; }
function makeTIFF({ width, height, bits = 8, spp = 3, compression = 1, photometric = 2,
  planar = 1, little = true, gray = false, predictor = 1, rowsPerStrip = 0, fill = null }) {
  const W16 = (b, o, v) => (little ? b.writeUInt16LE(v, o) : b.writeUInt16BE(v, o));
  const W32 = (b, o, v) => (little ? b.writeUInt32LE(v, o) : b.writeUInt32BE(v, o));
  // fill: 可选回调 (x, y, c) → 样本值（整数）
  const bytesPer = Math.max(1, bits / 8);
  const sppUsed = gray ? 1 : spp;
  const planes = planar === 2 ? sppUsed : 1;
  const rps = rowsPerStrip || height;
  const stripsPerPlane = Math.ceil(height / rps);
  const stripCount = planes * stripsPerPlane;

  // 构造像素数据
  const dataLen = width * height * sppUsed * bytesPer;
  const raw = Buffer.alloc(dataLen);
  const put = (pos, v) => {
    if (bits === 8) raw[pos] = v & 0xff;
    else if (bits === 16) {
      if (little) { raw[pos] = v & 0xff; raw[pos + 1] = (v >> 8) & 0xff; }
      else { raw[pos] = (v >> 8) & 0xff; raw[pos + 1] = v & 0xff; }
    }
  };
  const sampleVal = (x, y, c) => {
    const px = x / width, py = y / height;
    if (gray) return Math.round((0.2 + 0.6 * px) * ((1 << bits) - 1));
    // 三通道渐变：R 随 x，G 随 y，B 随 x+y
    const maxV = (1 << bits) - 1;
    const vals = [0.25 + 0.5 * px, 0.25 + 0.5 * py, 0.5 * ((px + py) / 2) + 0.25];
    return Math.round(vals[c] * maxV);
  };
  if (predictor === 2) {
    // 先写原始值，再水平差分
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        for (let c = 0; c < sppUsed; c++) {
          const pos = ((y * width + x) * sppUsed + c) * bytesPer;
          put(pos, sampleVal(x, y, c));
        }
      }
    }
    for (let y = 0; y < height; y++) {
      for (let x = width - 1; x >= 1; x--) {
        for (let c = 0; c < sppUsed; c++) {
          const pos = ((y * width + x) * sppUsed + c) * bytesPer;
          const prev = ((y * width + x - 1) * sppUsed + c) * bytesPer;
          for (let k = 0; k < bytesPer; k++) raw[pos + k] = (raw[pos + k] - raw[prev + k]) & 0xff;
        }
      }
    }
  } else {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        for (let c = 0; c < sppUsed; c++) {
          const pos = ((y * width + x) * sppUsed + c) * bytesPer;
          put(pos, sampleVal(x, y, c));
        }
      }
    }
  }

  // 压缩每个 strip
  const compress = (buf2) => {
    if (compression === 1) return buf2;
    if (compression === 5) return Buffer.from(lzwEncode(buf2));
    if (compression === 32773) return Buffer.from(packBitsEncode(buf2));
    if (compression === 8) return zlib.deflateSync(buf2);
    throw new Error('bad compression');
  };
  const stripData = [];
  for (let pl = 0; pl < planes; pl++) {
    for (let s = 0; s < stripsPerPlane; s++) {
      const startRow = s * rps;
      const rows = Math.min(rps, height - startRow);
      const slice = Buffer.alloc(rows * width * sppUsed * bytesPer);
      raw.copy(slice, 0, startRow * width * sppUsed * bytesPer, (startRow + rows) * width * sppUsed * bytesPer);
      stripData.push(compress(slice));
    }
  }

  // ---- IFD ----
  let entryCount = 9;
  if (predictor === 2) entryCount++;
  const ifdSize = 2 + entryCount * 12 + 4;
  const parts = [];
  const mk = (tag, type, count, valOrOff) => {
    const b = Buffer.alloc(12);
    W16(b, 0, tag);
    W16(b, 2, type);
    W32(b, 4, count);
    // 内联值：单个 SHORT 占字段开头 2 字节（按文件字节序）；其余按 4 字节（值或偏移）
    if (type === 3 && count === 1) W16(b, 8, valOrOff);
    else W32(b, 8, valOrOff >>> 0);
    return b;
  };
  const shorts = (arr) => {
    const b = Buffer.alloc(2 * arr.length);
    for (let i = 0; i < arr.length; i++) W16(b, i * 2, arr[i]);
    return b;
  };
  const longs = (arr) => {
    const b = Buffer.alloc(4 * arr.length);
    for (let i = 0; i < arr.length; i++) W32(b, i * 4, arr[i]);
    return b;
  };

  // 数据布局：bitsBuf → offsetsBuf → countsBuf → stripData
  // 注意 TIFF 规范：StripOffsets/StripByteCounts count=1 时值内联（= strip 偏移/长度本身）
  const bitsBuf = sppUsed > 1 ? shorts(Array(sppUsed).fill(bits)) : Buffer.alloc(0);
  const offsetsBuf = stripCount > 1 ? longs(stripData.map((_, i) => i)) : Buffer.alloc(0);
  const countsBuf = stripCount > 1 ? longs(stripData.map((d) => d.length)) : Buffer.alloc(0);
  const bodyStart = 8 + ifdSize + bitsBuf.length + offsetsBuf.length + countsBuf.length;
  let off = bodyStart;
  for (let i = 0; i < stripData.length; i++) {
    if (stripCount > 1) W32(offsetsBuf, i * 4, off);
    off += stripData[i].length;
  }

  const header = Buffer.alloc(8);
  header[0] = little ? 0x49 : 0x4d;
  header[1] = little ? 0x49 : 0x4d;
  W16(header, 2, 42);
  W32(header, 4, 8); // IFD 偏移 = 8

  const bitsStart = 8 + ifdSize;
  const offsetsStart = bitsStart + bitsBuf.length;
  const countsStart = offsetsStart + offsetsBuf.length;

  const entries = [];
  entries.push(mk(256, 4, 1, width)); // ImageWidth
  entries.push(mk(257, 4, 1, height)); // ImageLength
  entries.push(mk(258, 3, sppUsed, sppUsed > 1 ? bitsStart : bits)); // BitsPerSample
  entries.push(mk(259, 3, 1, compression)); // Compression
  entries.push(mk(262, 3, 1, photometric)); // Photometric
  entries.push(mk(273, 4, stripCount, stripCount > 1 ? offsetsStart : bodyStart)); // StripOffsets
  entries.push(mk(277, 3, 1, sppUsed)); // SamplesPerPixel
  entries.push(mk(278, 4, 1, rps)); // RowsPerStrip
  entries.push(mk(279, 4, stripCount, stripCount > 1 ? countsStart : stripData[0].length)); // StripByteCounts
  if (predictor === 2) entries.push(mk(317, 3, 1, 2)); // Predictor

  const ifd = Buffer.alloc(ifdSize);
  W16(ifd, 0, entries.length);
  entries.forEach((e, i) => e.copy(ifd, 2 + i * 12));
  W32(ifd, 2 + entries.length * 12, 0); // next IFD = 0

  const body = Buffer.concat(stripData);
  return Buffer.concat([header, ifd, bitsBuf, offsetsBuf, countsBuf, body]);
}

/* ---------- LZW 编码（TIFF 变体，MSB-first；256=clear、257=EOI、新条目从 258 起） ---------- */
function lzwEncode(data) {
  const out = [];
  let bits = [];
  const emit = (code, width) => {
    for (let i = width - 1; i >= 0; i--) bits.push((code >> i) & 1);
  };
  let dict = new Map();
  let nextCode = 258;
  const reset = () => { dict = new Map(); for (let i = 0; i < 256; i++) dict.set(String.fromCharCode(i), i); nextCode = 258; };
  reset();
  let width = 9;
  emit(256, 9); // clear
  let w = '';
  for (let i = 0; i < data.length; i++) {
    const c = String.fromCharCode(data[i]);
    if (dict.has(w + c)) { w += c; continue; }
    emit(dict.get(w), width);
    if (nextCode >= 4096) {
      // 字典满：发 clear 重置
      emit(256, width);
      reset();
      width = 9;
      w = c;
      continue;
    }
    dict.set(w + c, nextCode++);
    if (nextCode === (1 << width) && width < 12) width++;
    w = c;
  }
  if (w) emit(dict.get(w), width);
  emit(257, width); // EOI
  while (bits.length % 8) bits.push(0);
  const out2 = new Uint8Array(bits.length / 8);
  for (let i = 0; i < bits.length; i += 8) {
    let v = 0;
    for (let k = 0; k < 8; k++) v = (v << 1) | bits[i + k];
    out2[i / 8] = v;
  }
  return out2;
}

/* ---------- PackBits 编码（测试用） ---------- */
function packBitsEncode(data) {
  const out = [];
  let i = 0;
  while (i < data.length) {
    // 找重复段
    let run = 1;
    while (i + run < data.length && data[i + run] === data[i] && run < 128) run++;
    if (run >= 3) {
      out.push(1 - run, data[i]);
      i += run;
    } else {
      // 字面段
      const start = i;
      let len = 0;
      while (i < data.length && len < 128) {
        // 检查是否下一个是 ≥3 重复
        let r2 = 1;
        while (i + r2 < data.length && data[i + r2] === data[i] && r2 < 128) r2++;
        if (r2 >= 3) break;
        i++; len++;
      }
      out.push(len - 1);
      for (let k = 0; k < len; k++) out.push(data[start + k]);
    }
  }
  return Uint8Array.from(out);
}

/* ================= 测试 ================= */

console.log('\n[1] 真实尼康扫描件');
{
  const path = '/Users/zyh/Documents/harness/negative-studio/tif 示例/IMG3486.tif';
  if (fs.existsSync(path)) {
    const buf = fs.readFileSync(path);
    const t0 = Date.now();
    const res = await NegTiff.decodeTIFF(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
    const ms = Date.now() - t0;
    const pg = res.pages[0];
    assert(pg.width === 4482 && pg.height === 3348, `尺寸 4482×3348 (${pg.width}×${pg.height})`);
    assert(pg.bitsPerSample === 8, `8-bit (${pg.bitsPerSample})`);
    assert(res.pageCount === 2, `双页 IFD (${res.pageCount})`);
    assert(res.warnings.length === 0, `无警告 (${res.warnings.join(';') || '无'})`);
    assert(pg.icc && pg.icc.length > 100, `ICC 已读取 (${pg.icc ? pg.icc.length : 0}B)`);
    // 边框最亮处 ≈ 基色：R≈B>G（洋红基调），且 >0.5
    const { f32, width: w, height: h } = pg;
    let br = 0, bg = 0, bb = 0;
    const xs = Math.round(w * 0.05), ys = Math.round(h * 0.05);
    let n = 0;
    for (let y = h - ys; y < h; y += 3) for (let x = xs; x < w - xs; x += 3) {
      const j = (y * w + x) * 3;
      br += f32[j]; bg += f32[j + 1]; bb += f32[j + 2]; n++;
    }
    br /= n; bg /= n; bb /= n;
    assert(br > 0.65 && bg > 0.5 && bb > 0.65, `下边框为亮色基色 (${br.toFixed(2)},${bg.toFixed(2)},${bb.toFixed(2)})`);
    // 16-bit 精度路径（本文件 8-bit）：验证快速路径正确
    assert(f32.length === w * h * 3, '输出 Float32 尺寸正确');
    console.log(`  （解码耗时 ${ms}ms）`);
  } else {
    console.log('  （真实文件不存在，跳过）');
  }
}

console.log('\n[2] 合成 16-bit 无压缩（little + big endian）');
for (const little of [true, false]) {
  const tif = makeTIFF({ width: 64, height: 48, bits: 16, little, rowsPerStrip: 20 });
  const res = await NegTiff.decodeTIFF(tif.buffer.slice(tif.byteOffset, tif.byteOffset + tif.byteLength));
  const pg = res.pages[0];
  assert(pg.width === 64 && pg.height === 48, `${little ? 'II' : 'MM'} 尺寸`);
  const { f32, width: w } = pg;
  const j = (10 * w + 10) * 3;
  near(f32[j], 0.25 + 0.5 * (10 / 64), 0.01, `${little ? 'II' : 'MM'} R 通道值`);
  near(f32[j + 1], 0.25 + 0.5 * (10 / 48), 0.01, `${little ? 'II' : 'MM'} G 通道值`);
}

console.log('\n[3] 合成 8-bit LZW + PackBits + Deflate');
for (const [name, comp] of [['LZW', 5], ['PackBits', 32773], ['Deflate', 8]]) {
  const tif = makeTIFF({ width: 100, height: 80, bits: 8, compression: comp, rowsPerStrip: 25 });
  const res = await NegTiff.decodeTIFF(tif.buffer.slice(tif.byteOffset, tif.byteOffset + tif.byteLength));
  const pg = res.pages[0];
  assert(pg.width === 100 && pg.height === 80, `${name} 尺寸`);
  const { f32, width: w } = pg;
  const j = (50 * w + 30) * 3;
  near(f32[j], 0.25 + 0.5 * (30 / 100), 0.01, `${name} R 通道值`);
  near(f32[j + 1], 0.25 + 0.5 * (50 / 80), 0.01, `${name} G 通道值`);
  near(f32[j + 2], 0.5 * ((30 / 100 + 50 / 80) / 2) + 0.25, 0.01, `${name} B 通道值`);
}

console.log('\n[4] 灰度 + Predictor=2');
{
  const tif = makeTIFF({ width: 60, height: 40, bits: 16, spp: 1, photometric: 1, gray: true, predictor: 2 });
  const res = await NegTiff.decodeTIFF(tif.buffer.slice(tif.byteOffset, tif.byteOffset + tif.byteLength));
  const pg = res.pages[0];
  const { f32, width: w } = pg;
  const j = (20 * w + 20) * 3;
  const expect = 0.2 + 0.6 * (20 / 60);
  near(f32[j], expect, 0.01, '灰度→RGB 复制 (R)');
  near(f32[j + 1], expect, 0.01, '灰度→RGB 复制 (G)');
  near(f32[j + 2], expect, 0.01, '灰度→RGB 复制 (B)');
}

console.log('\n[5] 坏文件');
{
  let threw = false;
  try {
    await NegTiff.decodeTIFF(new Uint8Array([1, 2, 3, 4]).buffer);
  } catch (e) { threw = true; }
  assert(threw, '非 TIFF 抛出异常');
}

console.log(failed === 0 ? '\n全部通过 ✔' : `\n${failed} 项失败 ✘`);
process.exit(failed === 0 ? 0 : 1);
