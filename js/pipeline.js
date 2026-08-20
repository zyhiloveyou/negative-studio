/* ============================================================================
 * pipeline.js — 胶片负片去色罩与反转核心算法
 *
 * 算法来源（开源项目，思路借鉴 + 数学移植，非逐字复制）：
 *   1. darktable negadoctor (GPL-3.0)  — src/iop/negadoctor.c
 *      Kodak Cineon 密度学流程：透射率 u → 密度 d = -log10(u / Dmin)，
 *      除以基色透射 Dmin 即"去色罩"；在密度空间做白平衡增益与偏移；
 *      印相映射 p = 1 - 10^(-d)。
 *   2. negfix8 (GPL-2.0) — 逐通道黑点(基色)/白点(最密) 与 逐通道反差 gamma
 *      比值补偿 C-41 三层染料的对比度差异。
 *
 * 本模块为纯数学：输入输出均为 Float32Array（RGB 交错 [r,g,b,r,g,b,...]，
 * 值域 0..1，对应扫描仪的"透射率线性"数据）。不依赖任何浏览器 API，
 * 可在 Node 中直接单元测试。
 * ========================================================================== */

(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.NegPipeline = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const EPS = 1e-4; // 防止 log10(0)

  /* ---------- 工具 ---------- */

  function clamp(x, lo, hi) { return x < lo ? lo : x > hi ? hi : x; }

  // 输入线性化 LUT 缓存（key = inGamma）：u' = clamp(u)^inGamma
  const LUT_CACHE = new Map();
  function getLinLUT(inGamma) {
    if (LUT_CACHE.has(inGamma)) return LUT_CACHE.get(inGamma);
    const lut = new Float32Array(65536);
    for (let i = 0; i < 65536; i++) lut[i] = Math.pow(i / 65535, inGamma);
    LUT_CACHE.set(inGamma, lut);
    return lut;
  }

  // log10 LUT（65536 项，中心采样；[0] 对应 EPS 的 -4，避免 -Inf）
  const LOG10_LUT = (() => {
    const lut = new Float32Array(65536);
    lut[0] = Math.log10(EPS);
    for (let i = 1; i < 65536; i++) lut[i] = Math.log10((i + 0.5) / 65536);
    return lut;
  })();

  // 显示编码 LUT（4096 项，按 gamma 缓存）：v = x^(1/gamma)
  const ENCODE_CACHE = new Map();
  function getEncodeLUT(gamma) {
    if (ENCODE_CACHE.has(gamma)) return ENCODE_CACHE.get(gamma);
    const inv = 1 / gamma;
    const lut = new Float32Array(4096);
    for (let i = 0; i < 4096; i++) lut[i] = Math.pow(i / 4095, inv);
    ENCODE_CACHE.set(gamma, lut);
    return lut;
  }

  /** 透射率 → 密度（以基色 Dmin 为基准，天然去除 C-41 橙色色罩） */
  function densityFromTransmission(u, dmin) {
    return -Math.log10(clamp(u, EPS, 1) / dmin);
  }

  /** 密度 → 正片透射（印相曲线，darktable negadoctor: 1 - 10^(-d)） */
  function printFromDensity(d) {
    return 1 - Math.exp(-d * 2.302585092994046); // exp 比 pow(10,·) 快 ~3x
  }

  /* ==========================================================================
   * 主管线：负片扫描(线性透射) → 去色罩 → 反转 → 色调/色彩调整 → 显示编码
   *
   * @param {Float32Array} src  RGB 交错，值域 0..1（扫描线性透射率）
   * @param {number} w  宽度（像素）
   * @param {number} h  高度（像素）
   * @param {Object} P  参数对象（见 DEFAULT_PARAMS）
   * @param {Object} [opts] { out: 输出缓冲（复用）; rowStart/rowEnd: 分块处理行范围
   *                           （分块时锐化被跳过，需调用方统一做） }
   * @returns {Float32Array} 处理后 RGB 交错，值域 0..1（显示编码）
   * ========================================================================== */
  function processNegative(src, w, h, P, opts) {
    opts = opts || {};
    const rowStart = opts.rowStart || 0;
    const rowEnd = opts.rowEnd != null ? opts.rowEnd : h;
    const out = opts.out || new Float32Array(w * h * 3);
    const mode = P.mode || 'c41';

    // 逐通道反差补偿（negfix8 思路）：在密度空间乘系数。
    // C-41 蓝层(黄染料)反差最高、红层(青染料)最低，
    // 默认 1,1,1 —— 由 analyze 自动算出或用户微调。
    const cg = P.chanGamma || [1, 1, 1];

    // 密度空间每通道偏移（EV 单位 × log10(2) 换算成密度）
    const offsetEv = P.chanOffset || [0, 0, 0];
    const offD = [offsetEv[0] * 0.30103, offsetEv[1] * 0.30103, offsetEv[2] * 0.30103];
    // 黑场钳制（密度单位）：密度低于该值则裁到 0 → 基色/未曝光区域印相为纯黑
    const blackOffset = P.blackOffset != null ? P.blackOffset : 0;

    const ev = P.exposure || 0;
    const evMul = Math.pow(2, ev);
    const gamma = P.gamma != null ? P.gamma : 2.2; // 显示编码 gamma
    const contrast = (P.contrast || 0) / 100; // -1..1
    const sat = P.saturation != null ? P.saturation : 1;
    const temp = (P.temp || 0) / 100;   // -1..1
    const tint = (P.tint || 0) / 100;   // -1..1
    const blackClip = P.blackClip || 0; // 0..1
    const whiteClip = P.whiteClip || 0; // 0..1
    const sharpAmt = (P.sharpen || 0) / 100 * 0.8;
    const printMode = P.printMode || 'linear'; // 'linear' | 'paper'
    const Dref = P.Dref != null ? P.Dref : 1.2;
    const doSharpen = sharpAmt > 0.001 && rowStart === 0 && rowEnd === h;

    // 色温/色调：在显示空间对 R/B 通道做乘性增益
    const tempR = 1 + temp * 0.35;
    const tempB = 1 - temp * 0.35;
    const tintG = 1 + tint * 0.25;
    const tintR = 1 - tint * 0.25;
    const tintB = 1 - tint * 0.25;
    const kR = tempR * tintR;
    const kG = tintG;
    const kB = tempB * tintB;

    // 对比度 S 曲线（tanh 平滑，范围 [0,1] 不会过冲）
    const contrastK = clamp(contrast, -1, 1) * 2.5;

    const isBW = mode === 'bw';
    const isPositive = mode === 'positive';

    // 输入线性化 LUT + log10 LUT + 编码 LUT（全部查表，避免逐像素数学函数）
    const inGamma = P.inGamma != null ? P.inGamma : 1;
    const linLUT = inGamma === 1 ? null : getLinLUT(inGamma);
    const encLUT = getEncodeLUT(gamma);
    const invDref = 1 / Math.max(Dref, 0.2);
    const LOG = LOG10_LUT;

    let dmin, wb;
    if (isPositive) {
      dmin = [1, 1, 1];
      wb = [1, 1, 1];
    } else {
      dmin = P.Dmin || [1, 1, 1];
      wb = P.wb || [1, 1, 1];
    }
    // 预计算 log10(dmin)：d = -log10(u/dmin) = log10(dmin) - log10(u)
    const logDmin = [Math.log10(dmin[0]), Math.log10(dmin[1]), Math.log10(dmin[2])];
    const paper = printMode === 'paper';
    const hasClip = blackClip > 0 || whiteClip > 0;
    const lo = blackClip, hi = 1 - whiteClip;
    const doSat = sat !== 1 && !isBW;
    const doTemp = (temp !== 0 || tint !== 0) && !isBW;

    const start = rowStart * w;
    const end = rowEnd * w;
    for (let i = start; i < end; i++) {
      const j = i * 3;
      let r = src[j], g = src[j + 1], b = src[j + 2];
      let pR, pG, pB;

      if (isPositive) {
        // 正片（幻灯片）：不反转，直接线性处理
        pR = r; pG = g; pB = b;
      } else {
        // ---- 去色罩 + 反转（密度空间，全 LUT 查表） ----
        // u = linLUT ∈ [0,1]（幂变换保界）→ 索引直接截断，无需 clamp
        const uR = linLUT ? linLUT[r * 65535 | 0] : r;
        const uG = linLUT ? linLUT[g * 65535 | 0] : g;
        const uB = linLUT ? linLUT[b * 65535 | 0] : b;
        let dR = (logDmin[0] - LOG[uR * 65535 | 0]) * cg[0] + offD[0];
        let dG = (logDmin[1] - LOG[uG * 65535 | 0]) * cg[1] + offD[1];
        let dB = (logDmin[2] - LOG[uB * 65535 | 0]) * cg[2] + offD[2];
        // 白平衡（密度空间增益，由灰点算出）
        dR *= wb[0]; dG *= wb[1]; dB *= wb[2];
        // 黑场钳制：基色（密度≈0）→ 纯黑，未曝光区域/边框不会发灰
        if (blackOffset !== 0) {
          if (dR < blackOffset) dR = 0;
          if (dG < blackOffset) dG = 0;
          if (dB < blackOffset) dB = 0;
        }
        // 印相（密度 → 正片线性）：
        //   linear = 线性恢复（d/Dref，高光归一化；对输入 gamma 误差不敏感，黑场天然为 0）
        //   paper  = 纸基印相曲线 1-10^(-d)（经典模拟放大，阴影抬升更强）
        if (paper) {
          pR = 1 - Math.exp(-dR * 2.302585092994046);
          pG = 1 - Math.exp(-dG * 2.302585092994046);
          pB = 1 - Math.exp(-dB * 2.302585092994046);
        } else {
          pR = clamp(dR * invDref, 0, 1);
          pG = clamp(dG * invDref, 0, 1);
          pB = clamp(dB * invDref, 0, 1);
        }
      }

      // ---- 曝光（线性） ----
      pR *= evMul; pG *= evMul; pB *= evMul;

      // ---- 黑/白裁切（在编码前做，避免色偏） ----
      if (hasClip) {
        if (lo > 0) {
          pR = Math.max(0, pR - lo) / (1 - lo);
          pG = Math.max(0, pG - lo) / (1 - lo);
          pB = Math.max(0, pB - lo) / (1 - lo);
        }
        if (hi < 1) {
          pR = clamp(pR / hi, 0, 1);
          pG = clamp(pG / hi, 0, 1);
          pB = clamp(pB / hi, 0, 1);
        }
      }

      // ---- 显示编码 gamma（LUT） ----
      let vR = encLUT[clamp(pR, 0, 1) * 4095 | 0];
      let vG = encLUT[clamp(pG, 0, 1) * 4095 | 0];
      let vB = encLUT[clamp(pB, 0, 1) * 4095 | 0];

      // ---- 对比度 ----
      if (contrast !== 0) {
        vR = 0.5 + 0.5 * Math.tanh(contrastK * (vR - 0.5) * 2);
        vG = 0.5 + 0.5 * Math.tanh(contrastK * (vG - 0.5) * 2);
        vB = 0.5 + 0.5 * Math.tanh(contrastK * (vB - 0.5) * 2);
      }

      // ---- 饱和度 ----
      if (doSat) {
        const luma = 0.2126 * vR + 0.7152 * vG + 0.0722 * vB;
        vR = luma + (vR - luma) * sat;
        vG = luma + (vG - luma) * sat;
        vB = luma + (vB - luma) * sat;
      }

      // ---- 色温/色调 ----
      if (doTemp) {
        vR *= kR; vG *= kG; vB *= kB;
      }

      // ---- 黑白模式 ----
      if (isBW) {
        const luma = 0.2126 * vR + 0.7152 * vG + 0.0722 * vB;
        vR = vG = vB = luma;
      }

      out[j] = clamp(vR, 0, 1);
      out[j + 1] = clamp(vG, 0, 1);
      out[j + 2] = clamp(vB, 0, 1);
    }

    // ---- 锐化（unsharp mask，3×3 盒式近似；分块调用时跳过，由调用方统一处理） ----
    if (doSharpen) {
      unsharpMask(out, w, h, sharpAmt);
    }

    return out;
  }

  /** 简单 3×3 unsharp mask（在最终显示空间做） */
  function unsharpMask(f32, w, h, amt) {
    const n = w * h;
    const tmp = new Float32Array(f32);
    const inv9 = 1 / 9;
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const i = (y * w + x) * 3;
        for (let c = 0; c < 3; c++) {
          let sum = 0;
          for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
              sum += tmp[((y + dy) * w + (x + dx)) * 3 + c];
            }
          }
          const blur = sum * inv9;
          f32[i + c] = clamp(tmp[i + c] + (tmp[i + c] - blur) * amt, 0, 1);
        }
      }
    }
  }

  /* ==========================================================================
   * 自动分析：从负片扫描本身估计 Dmin(基色) / 灰点 / Dmax(最密)
   * ========================================================================== */
  const analyze = {
    /**
     * 逐通道直方图（bins 个桶）
     * @returns {{ch: Float32Array[3], luma: Float32Array, total: number}}
     */
    histogram(f32, w, h, bins) {
      bins = bins || 256;
      const ch = [new Float32Array(bins), new Float32Array(bins), new Float32Array(bins)];
      const luma = new Float32Array(bins);
      const n = w * h;
      for (let i = 0; i < n; i++) {
        const j = i * 3;
        const r = f32[j], g = f32[j + 1], b = f32[j + 2];
        ch[0][Math.min(bins - 1, (r * bins) | 0)]++;
        ch[1][Math.min(bins - 1, (g * bins) | 0)]++;
        ch[2][Math.min(bins - 1, (b * bins) | 0)]++;
        luma[Math.min(bins - 1, ((0.2126 * r + 0.7152 * g + 0.0722 * b) * bins) | 0)]++;
      }
      return { ch, luma, total: n };
    },

    /** 从直方图求百分位值（0..1 值域），p 为 0..1 */
    percentile(hist, total, p) {
      const bins = hist.length;
      const target = p * total;
      let acc = 0;
      for (let i = 0; i < bins; i++) {
        acc += hist[i];
        if (acc >= target) return (i + 0.5) / bins;
      }
      return 1;
    },

    /**
     * 边框采样估计基色 Dmin（未曝光区域的透射颜色 = 色罩）。
     * 取图像四周 ratio 宽度的环形区域，逐通道中位数。
     */
    borderDmin(f32, w, h, ratio) {
      ratio = ratio || 0.06;
      const xs = Math.max(1, Math.round(w * ratio));
      const ys = Math.max(1, Math.round(h * ratio));
      const samples = [[], [], []];
      for (let y = 0; y < h; y++) {
        const inBorderY = y < ys || y >= h - ys;
        for (let x = 0; x < w; x++) {
          const inBorderX = x < xs || x >= w - xs;
          if (!inBorderX && !inBorderY) continue;
          const j = (y * w + x) * 3;
          samples[0].push(f32[j]);
          samples[1].push(f32[j + 1]);
          samples[2].push(f32[j + 2]);
        }
      }
      if (samples[0].length === 0) return null;
      const med = (arr) => {
        arr.sort((a, b) => a - b);
        return arr[arr.length >> 1];
      };
      return [med(samples[0]), med(samples[1]), med(samples[2])];
    },

    /**
     * 帧内容（去掉边框）的高密度百分位 → Dmax 参考
     * @returns {number[]} 密度 [r,g,b]，以 dmin 为基准
     */
    frameDmax(f32, w, h, dmin, ratio, pct) {
      ratio = ratio || 0.06;
      pct = pct != null ? pct : 0.999;
      const xs = Math.max(1, Math.round(w * ratio));
      const ys = Math.max(1, Math.round(h * ratio));
      const hist = [new Float32Array(1024), new Float32Array(1024), new Float32Array(1024)];
      let total = 0;
      for (let y = ys; y < h - ys; y++) {
        for (let x = xs; x < w - xs; x++) {
          const j = (y * w + x) * 3;
          for (let c = 0; c < 3; c++) {
            const d = densityFromTransmission(f32[j + c], dmin[c]);
            // 密度 0..4 映射到 1024 桶；负密度（透射高于基色估计）钳到 0 桶
            const bin = Math.min(1023, Math.max(0, (d / 4 * 1024) | 0));
            hist[c][bin]++;
          }
          total++;
        }
      }
      if (total === 0) return null;
      const res = [];
      for (let c = 0; c < 3; c++) {
        res.push(analyze.percentile(hist[c], total, pct) / 1024 * 4);
      }
      return res;
    },

    /**
     * 自动灰点：帧内容中密度处于中位数附近的像素的平均透射色。
     * 返回 { rgb: number[3], density: number[3] }，density 以 dmin 为基准。
     */
    autoGreyPoint(f32, w, h, dmin, ratio) {
      ratio = ratio || 0.06;
      const xs = Math.max(1, Math.round(w * ratio));
      const ys = Math.max(1, Math.round(h * ratio));
      // 1) 全帧密度直方图找中位密度（用 luma 密度近似）
      const hist = new Float32Array(1024);
      const total = [];
      let count = 0;
      for (let y = ys; y < h - ys; y++) {
        for (let x = xs; x < w - xs; x++) {
          const j = (y * w + x) * 3;
          let dsum = 0;
          for (let c = 0; c < 3; c++) {
            dsum += densityFromTransmission(f32[j + c], dmin[c]);
          }
          const d = dsum / 3;
          const bin = Math.min(1023, (d / 4 * 1024) | 0);
          hist[bin]++;
          count++;
        }
      }
      if (count === 0) return null;
      const medD = analyze.percentile(hist, count, 0.5) / 1024 * 4;
      // 2) 收集密度接近中位数 ±0.12 的像素，取平均
      let ar = 0, ag = 0, ab = 0, n = 0;
      for (let y = ys; y < h - ys; y++) {
        for (let x = xs; x < w - xs; x++) {
          const j = (y * w + x) * 3;
          let dsum = 0;
          for (let c = 0; c < 3; c++) {
            dsum += densityFromTransmission(f32[j + c], dmin[c]);
          }
          const d = dsum / 3;
          if (Math.abs(d - medD) < 0.12) {
            ar += f32[j]; ag += f32[j + 1]; ab += f32[j + 2]; n++;
          }
        }
      }
      if (n === 0) return null;
      const rgb = [ar / n, ag / n, ab / n];
      const density = [0, 1, 2].map((c) => densityFromTransmission(rgb[c], dmin[c]));
      return { rgb, density };
    },
  };

  return { processNegative, unsharpMask, analyze, densityFromTransmission, printFromDensity, clamp };
});
