/* ============================================================================
 * tiff.js — 纯 JS TIFF 解码器（浏览器 + Node 通用，无依赖）
 *
 * 支持范围（覆盖尼康扫描仪输出）：
 *   - 字节序：II / MM；版本 42；多 IFD 分页（默认只解码第一页，返回总页数）
 *   - 像素格式：8/16-bit 无符号整数、32-bit float、1-bit 位图、灰度/RGB/调色板
 *   - 压缩：1 无压缩 / 5 LZW(TIFF 变体, MSB-first) / 32773 PackBits /
 *            8 Adobe Deflate(zlib) / 32946 Deflate
 *   - PlanarConfiguration 1(chunky) / 2(planar)；Predictor 2(水平差分)
 *   - Orientation 1/3/6/8；ICC Profile 原样读取（本工具不做色彩管理）
 *
 * 输出：Float32Array RGB 交错（值域 0..1），16-bit 输入保留完整精度，
 *       可直接喂给 pipeline.js 的密度空间去色罩管线。
 * ========================================================================== */

(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.NegTiff = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const TYPE_SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8 };
  const TAG = {
    WIDTH: 256, HEIGHT: 257, BITSPERSAMPLE: 258, COMPRESSION: 259,
    PHOTOMETRIC: 262, FILLORDER: 266, STRIPOFFSETS: 273, ORIENTATION: 274,
    SAMPLESPERPIXEL: 277, ROWSPERSTRIP: 278, STRIPBYTECOUNTS: 279,
    PLANARCONFIG: 284, PREDICTOR: 317, COLORMAP: 320, SAMPLEFORMAT: 339,
    ICCPROFILE: 34675,
  };

  /* ---------------- 二进制读取 ---------------- */
  class BinReader {
    constructor(buf) {
      this.dv = new DataView(buf);
      this.little = this.dv.getUint16(0) === 0x4949; // 'II'
    }
    u8(o) { return this.dv.getUint8(o); }
    u16(o) { return this.dv.getUint16(o, this.little); }
    u32(o) { return this.dv.getUint32(o, this.little); }
    i16(o) { return this.dv.getInt16(o, this.little); }
    f32(o) { return this.dv.getFloat32(o, this.little); }
  }

  /**
   * 读取 IFD entry 的值。
   * @param {BinReader} r
   * @param {number} type
   * @param {number} count
   * @param {number} valueOff entry 中记录的偏移
   * @param {number} inlinePos entry 值字段内联位置（size<=4 时值就存在这里）
   */
  function readValues(r, type, count, valueOff, inlinePos) {
    const size = TYPE_SIZE[type] || 1;
    const total = size * count;
    let off = total <= 4 ? inlinePos : valueOff;
    const out = [];
    if (type === 2) { // ASCII
      return String.fromCharCode.apply(null, new Uint8Array(r.dv.buffer, off, count)).replace(/\0+$/, '');
    }
    for (let i = 0; i < count; i++) {
      switch (type) {
        case 1: case 7: out.push(r.dv.getUint8(off)); break;
        case 3: out.push(r.u16(off)); break;
        case 4: out.push(r.u32(off)); break;
        case 6: out.push(r.dv.getInt8(off)); break;
        case 8: out.push(r.i16(off)); break;
        case 9: out.push(r.dv.getInt32(off, r.little)); break;
        case 11: out.push(r.f32(off)); break;
        case 12: out.push(r.dv.getFloat64(off, r.little)); break;
        case 5: case 10: {
          const num = r.u32(off), den = r.u32(off + 4);
          out.push(den ? num / den : 0);
          off += 4;
          break;
        }
        default: out.push(0);
      }
      off += size;
    }
    return out;
  }

  /* ---------------- 解压 ---------------- */

  /** TIFF LZW（MSB-first，clear=256，EOI=257，码宽 9→12 bit） */
  function lzwDecode(data) {
    const out = [];
    let bitPos = 0;
    let codeWidth = 9;
    let dict = [];
    const resetDict = () => {
      dict = [];
      for (let i = 0; i < 256; i++) dict.push([i]);
      dict.push(null, null); // 占位：256=clear、257=EOI，新条目从 258 起编号
      codeWidth = 9;
    };
    resetDict();
    let prev = null;
    const getCode = () => {
      if (bitPos + codeWidth > data.length * 8) return -1;
      let v = 0;
      for (let i = 0; i < codeWidth; i++) {
        const byte = data[Math.floor(bitPos / 8)];
        const bit = (byte >> (7 - (bitPos % 8))) & 1;
        v = (v << 1) | bit;
        bitPos++;
      }
      return v;
    };
    for (;;) {
      const code = getCode();
      if (code < 0) break;
      if (code === 256) { resetDict(); prev = null; continue; }
      if (code === 257) break;
      let entry;
      if (code < dict.length && dict[code]) entry = dict[code];
      else if (code === dict.length && prev) entry = prev.concat(prev[0]); // KwKwK
      else break; // 数据损坏
      for (let i = 0; i < entry.length; i++) out.push(entry[i]);
      if (prev) {
        dict.push(prev.concat(entry[0]));
        // 字典填满当前码宽能表示的范围时升宽
        if (dict.length === (1 << codeWidth) && codeWidth < 12) codeWidth++;
      }
      prev = entry;
    }
    return out;
  }

  /** PackBits（TIFF 32773） */
  function packBitsDecode(data) {
    const out = [];
    let i = 0;
    while (i < data.length) {
      const n = data[i++];
      if (n >= 0) {
        const count = n + 1;
        for (let k = 0; k < count && i < data.length; k++) out.push(data[i++]);
      } else if (n === -128) {
        // noop
      } else {
        const count = 1 - n;
        if (i >= data.length) break;
        const v = data[i++];
        for (let k = 0; k < count; k++) out.push(v);
      }
    }
    return out;
  }

  async function inflate(data) {
    if (typeof DecompressionStream !== 'undefined') {
      const ds = new DecompressionStream('deflate');
      const stream = new Blob([data]).stream().pipeThrough(ds);
      const buf = await new Response(stream).arrayBuffer();
      return new Uint8Array(buf);
    }
    const zlib = await import('node:zlib');
    return new Uint8Array(zlib.inflateSync(Buffer.from(data)));
  }

  /* ---------------- 像素解码 ---------------- */

  /** Predictor=2 水平差分还原（8/16-bit） */
  function applyPredictor(raw, w, h, bytesPerSample, spp) {
    const bps = bytesPerSample;
    const rowBytes = w * spp * bps;
    for (let y = 0; y < h; y++) {
      for (let x = 1; x < w; x++) {
        const p = y * rowBytes + x * spp * bps;
        const q = p - spp * bps;
        for (let k = 0; k < spp * bps; k++) {
          raw[p + k] = (raw[p + k] + raw[q + k]) & 0xff;
        }
      }
    }
  }

  /**
   * 从原始字节构建 RGB Float32。
   * @param {Uint8Array[]} rawPlanes planar=1 → [整幅]; planar=2 → [R,G,B,...]
   */
  function buildFloat(w, h, spp, bits, sampleFormat, photometric, planar, rawPlanes, predictor, colormap, little, warnings) {
    const total = w * h;
    const f32 = new Float32Array(total * 3);
    const raw = rawPlanes[0];

    // 按位深/格式/字节序读取单个样本 0..1
    const readSample = (pos) => {
      if (bits === 8) return raw[pos] / 255;
      if (bits === 16) {
        const v = little ? (raw[pos * 2] | (raw[pos * 2 + 1] << 8)) : (raw[pos * 2] << 8) | raw[pos * 2 + 1];
        return sampleFormat === 2 ? (v + 32768) / 65535 : v / 65535; // signed → 0..1
      }
      if (bits === 32) {
        const dv = new DataView(raw.buffer, raw.byteOffset);
        const v = dv.getFloat32(pos * 4, little);
        return Math.max(0, Math.min(1, v));
      }
      if (bits === 1) { const byte = raw[pos >> 3]; return (byte >> (7 - (pos & 7))) & 1; }
      warnings.push('不支持的位深 ' + bits + '，按 8-bit 近似');
      return raw[pos] / 255;
    };

    if (photometric === 3) { // 调色板
      if (!colormap) throw new Error('调色板 TIFF 缺少 Colormap tag');
      for (let i = 0; i < total; i++) {
        const idx = Math.min(255, raw[i]);
        f32[i * 3] = colormap[idx] / 65535;
        f32[i * 3 + 1] = colormap[256 + idx] / 65535;
        f32[i * 3 + 2] = colormap[512 + idx] / 65535;
      }
      return f32;
    }

    if (planar === 1) {
      if (spp === 1) { // 灰度
        for (let i = 0; i < total; i++) {
          let v = readSample(i);
          if (photometric === 0) v = 1 - v;
          f32[i * 3] = f32[i * 3 + 1] = f32[i * 3 + 2] = v;
        }
      } else {
        for (let i = 0; i < total; i++) {
          for (let c = 0; c < 3; c++) {
            let v = readSample(i * spp + c);
            if (photometric === 0) v = 1 - v;
            f32[i * 3 + c] = v;
          }
        }
      }
    } else {
      for (let pl = 0; pl < Math.min(spp, 3); pl++) {
        const plane = rawPlanes[pl];
        for (let i = 0; i < total; i++) {
          let v = readSample(i);
          f32[i * 3 + pl] = v;
        }
      }
      // 其余通道补灰
      for (let i = 0; i < total; i++) {
        for (let c = spp; c < 3; c++) f32[i * 3 + c] = f32[i * 3];
      }
    }
    return f32;
  }

  function rotateForOrientation(f32, w, h, orientation) {
    if (orientation === 1 || !orientation) return { f32, w, h };
    const rot = (f, W, H) => { // 顺时针 90°
      const out = new Float32Array(f.length);
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const s = (y * W + x) * 3, d = (x * H + (H - 1 - y)) * 3;
        out[d] = f[s]; out[d + 1] = f[s + 1]; out[d + 2] = f[s + 2];
      }
      return { f32: out, w: H, h: W };
    };
    const flipH = (f, W, H) => {
      const out = new Float32Array(f.length);
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const s = (y * W + x) * 3, d = (y * W + (W - 1 - x)) * 3;
        out[d] = f[s]; out[d + 1] = f[s + 1]; out[d + 2] = f[s + 2];
      }
      return out;
    };
    const flipV = (f, W, H) => {
      const out = new Float32Array(f.length);
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const s = (y * W + x) * 3, d = ((H - 1 - y) * W + x) * 3;
        out[d] = f[s]; out[d + 1] = f[s + 1]; out[d + 2] = f[s + 2];
      }
      return out;
    };
    if (orientation === 2) return { f32: flipH(f32, w, h), w, h };
    if (orientation === 3) return { f32: flipH(flipV(f32, w, h), w, h), w, h };
    if (orientation === 4) return { f32: flipV(f32, w, h), w, h };
    if (orientation === 5) { const r = rot(f32, w, h); return { f32: flipH(r.f32, r.w, r.h), w: r.w, h: r.h }; }
    if (orientation === 6) return rot(f32, w, h);
    if (orientation === 7) { const r = rot(f32, w, h); return { f32: flipV(r.f32, r.w, r.h), w: r.w, h: r.h }; }
    if (orientation === 8) { const r = rot(f32, w, h); const r2 = rot(r.f32, r.w, r.h); return rot(r2.f32, r2.w, r2.h); }
    return { f32, w, h };
  }

  /* ---------------- 主入口 ---------------- */

  /**
   * 解码 TIFF
   * @param {ArrayBuffer} buffer
   * @param {Object} [opts] { maxPages: 只解码前 N 页（默认 1，其余页仅统计） }
   * @returns {Promise<{pages: Array<{width,height,f32,bitsPerSample,samplesPerPixel,photometric,orientation,icc: Uint8Array|null}>,
   *                    pageCount: number, warnings: string[]}>}
   */
  async function decodeTIFF(buffer, opts) {
    opts = opts || {};
    const maxPages = opts.maxPages != null ? opts.maxPages : 1;
    const r = new BinReader(buffer);
    const warnings = [];
    if (r.u16(2) !== 42) throw new Error('不是有效的 TIFF 文件 (magic≠42)');

    let ifdOffset = r.u32(4);
    const pages = [];
    let pageCount = 0;
    const visited = new Set();

    while (ifdOffset > 0 && ifdOffset < buffer.byteLength && !visited.has(ifdOffset)) {
      visited.add(ifdOffset);
      pageCount++;
      const entries = r.u16(ifdOffset);
      const tags = {};
      let p = ifdOffset + 2;
      for (let i = 0; i < entries; i++) {
        const tag = r.u16(p);
        const type = r.u16(p + 2);
        const count = r.u32(p + 4);
        const valueOff = r.u32(p + 8);
        tags[tag] = { type, count, values: readValues(r, type, count, valueOff, p + 8) };
        p += 12;
      }
      const nextIfd = r.u32(p);
      ifdOffset = nextIfd;

      const get = (tag) => tags[tag] && tags[tag].values;
      const getNum = (tag, dflt) => {
        const v = get(tag);
        return v && v.length ? v[0] : dflt;
      };

      const w = getNum(TAG.WIDTH, 0);
      const h = getNum(TAG.HEIGHT, 0);
      if (!w || !h) { warnings.push('第 ' + pageCount + ' 页缺少宽高，跳过'); continue; }
      if (pageCount > maxPages) continue; // 只统计，不解码

      const bits = getNum(TAG.BITSPERSAMPLE, 8);
      const spp = getNum(TAG.SAMPLESPERPIXEL, 1);
      const compression = getNum(TAG.COMPRESSION, 1);
      const photometric = getNum(TAG.PHOTOMETRIC, 1);
      const planar = getNum(TAG.PLANARCONFIG, 1);
      const predictor = getNum(TAG.PREDICTOR, 1);
      const orientation = getNum(TAG.ORIENTATION, 1);
      const sampleFormat = getNum(TAG.SAMPLEFORMAT, 1);
      const rowsPerStrip = getNum(TAG.ROWSPERSTRIP, h);
      const stripOffsets = get(TAG.STRIPOFFSETS);
      const stripByteCounts = get(TAG.STRIPBYTECOUNTS);
      const colormap = get(TAG.COLORMAP);
      // ICC profile（UNDEFINED 类型，count=字节数）
      let icc = null;
      if (tags[TAG.ICCPROFILE]) {
        const t = tags[TAG.ICCPROFILE];
        if (t.count * 1 > 4 && t.values && t.values.length) {
          try { icc = new Uint8Array(buffer.slice(t.values[0], t.values[0] + t.count)); } catch (e) { icc = null; }
        }
      }

      if (getNum(TAG.FILLORDER, 1) === 2) warnings.push('FillOrder=2 未实现（8/16-bit 扫描几乎不用）');
      if (!stripOffsets || !stripOffsets.length) throw new Error('缺少 StripOffsets');

      const planes = planar === 2 ? spp : 1;
      const stripsPerPlane = Math.ceil(h / rowsPerStrip);
      const bytesPerSample = Math.max(1, bits / 8);
      const rawPlanes = [];

      for (let pl = 0; pl < planes; pl++) {
        const planeRows = [];
        for (let s = 0; s < stripsPerPlane; s++) {
          const idx = pl * stripsPerPlane + s;
          if (idx >= stripOffsets.length) break;
          const off = stripOffsets[idx];
          let len = stripByteCounts && stripByteCounts[idx] != null ? stripByteCounts[idx] : 0;
          if (off + len > buffer.byteLength) { warnings.push('strip 越界，截断'); len = Math.max(0, buffer.byteLength - off); }
          const bytes = new Uint8Array(buffer, off, len);
          let dec;
          if (compression === 1) dec = bytes;
          else if (compression === 5) dec = new Uint8Array(lzwDecode(bytes));
          else if (compression === 32773) dec = new Uint8Array(packBitsDecode(bytes));
          else if (compression === 8 || compression === 32946) dec = await inflate(bytes);
          else throw new Error('不支持的压缩方式: ' + compression);
          planeRows.push(dec);
        }
        const perRow = w * (planar === 2 ? 1 : spp) * bytesPerSample;
        const joined = new Uint8Array(h * perRow);
        let dst = 0;
        for (let s = 0; s < planeRows.length; s++) {
          const rowsThis = Math.min(rowsPerStrip, h - s * rowsPerStrip);
          const need = rowsThis * perRow;
          joined.set(planeRows[s].subarray(0, need), dst);
          dst += need;
        }
        if (predictor === 2) applyPredictor(joined, w, h, bytesPerSample, planar === 2 ? 1 : spp);
        rawPlanes.push(joined);
      }

      const f32 = buildFloat(w, h, spp, bits, sampleFormat, photometric, planar, rawPlanes, predictor, colormap, r.little, warnings);
      const oriented = rotateForOrientation(f32, w, h, orientation);
      pages.push({
        width: oriented.w,
        height: oriented.h,
        f32: oriented.f32,
        bitsPerSample: bits,
        samplesPerPixel: spp,
        photometric,
        orientation,
        icc,
      });
    }

    if (!pages.length) throw new Error('TIFF 中没有可解码的图像页');
    return { pages, pageCount, warnings };
  }

  return { decodeTIFF, lzwDecode, packBitsDecode };
});
