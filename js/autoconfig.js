/* ============================================================================
 * autoconfig.js — 从负片扫描自动推导全套去色罩参数（纯数学，可单测）
 *
 * 流程（借鉴 darktable negadoctor / negfix8，针对真实扫描件增强）：
 *   1. 估计输入 gamma：Nikon Scan 等软件常输出 gamma 编码的 8-bit 数据。
 *      密度对输入 gamma 满足 d_g = g·d_1（当 Dmin 同源缩放），
 *      因此遍历候选 g，选使帧内密度范围(99%分位)最接近 C-41 典型值(≈1.1)的 g。
 *   2. 边框高百分位(95%) → 基色透射 Dmin（抗片夹阴影/渐晕）
 *   3. 帧内透射范围 → negfix8 式逐通道反差系数
 *   4. 自动灰点（帧内密度范围的相对中点簇）→ 密度空间白平衡 wb
 * ========================================================================== */

(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.NegAutoConfig = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const EPS = 1e-4;
  const clamp = (x, lo, hi) => (x < lo ? lo : x > hi ? hi : x);
  const dens = (u, dmin) => -Math.log10(clamp(u, EPS, 1) / dmin);

  /** 直方图分位（O(n)，值域 0..maxVal），返回 0..maxVal */
  function percentile(arr, p, maxVal, bins) {
    bins = bins || 4096;
    const h = new Float32Array(bins);
    for (let i = 0; i < arr.length; i++) {
      let idx = (arr[i] / maxVal * bins) | 0;
      if (idx < 0) idx = 0; else if (idx >= bins) idx = bins - 1;
      h[idx]++;
    }
    const t = p * arr.length;
    let acc = 0;
    for (let i = 0; i < bins; i++) { acc += h[i]; if (acc >= t) return (i + 0.5) / bins * maxVal; }
    return maxVal;
  }

  /** 边框基色估计：四边分别取高分位，逐通道取最亮边。
   *  片夹常遮挡部分边框（本扫描仪左/上边几乎全黑、右/下边露出基色），
   *  环形混合分位会被大面积遮挡区拉低，按边取最亮才接近真实基色。 */
  function borderPctl(f32, w, h, ratio, p) {
    ratio = ratio || 0.05;
    p = p != null ? p : 0.97;
    const xs = Math.max(1, Math.round(w * ratio));
    const ys = Math.max(1, Math.round(h * ratio));
    const edges = [
      [xs, 0, w - xs, ys],         // 上
      [xs, h - ys, w - xs, h],     // 下
      [0, ys, xs, h - ys],         // 左
      [w - xs, ys, w, h - ys],     // 右
    ];
    const perEdge = [];
    for (const [x0, y0, x1, y1] of edges) {
      const s = [[], [], []];
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const j = (y * w + x) * 3;
          s[0].push(f32[j]); s[1].push(f32[j + 1]); s[2].push(f32[j + 2]);
        }
      }
      if (!s[0].length) continue;
      perEdge.push([percentile(s[0], p, 1), percentile(s[1], p, 1), percentile(s[2], p, 1)]);
    }
    if (!perEdge.length) return null;
    const res = [0, 0, 0];
    for (const e of perEdge) {
      for (let c = 0; c < 3; c++) if (e[c] > res[c]) res[c] = e[c];
    }
    // 所有边都接近黑（片夹完全挡光）→ 无效基色
    if (res[0] < 0.02 || res[1] < 0.02 || res[2] < 0.02) return null;
    return res;
  }

  /** 帧内最亮像素簇的平均透射色（基色兜底估计）。
   *  负片透射最高处 = 场景暗部（所有通道 scene 亮度都低），
   *  其透射 ≈ 基色 × 10^(-k·L暗) → 通道比例与基色一致。
   *  簇按 min(r,g,b) 选择：彩色块（某通道 scene 亮度高）min 低，不会入选；
   *  luma 加权会选到彩色块（如蓝块的 G 透射很高），破坏比例。 */
  function frameBrightestCluster(f32, w, h, ratio) {
    ratio = ratio || 0.05;
    const xs = Math.max(1, Math.round(w * ratio));
    const ys = Math.max(1, Math.round(h * ratio));
    const step = w * h > 1e6 ? 2 : 1;
    const top = [];
    const topN = 512;
    for (let y = ys; y < h - ys; y += step) {
      for (let x = xs; x < w - xs; x += step) {
        const j = (y * w + x) * 3;
        const r = f32[j], g = f32[j + 1], b = f32[j + 2];
        const m = Math.min(r, g, b);
        // 通道比例过滤：单通道突出的彩色块（如暗部红色物体）min 会与中性暗部平局，
        // 用 max/min 比值剔除（scene 暗部各通道密度都低，比例接近基色）
        const mx = Math.max(r, g, b);
        if (mx / Math.max(m, 1e-4) > 1.5) continue;
        if (top.length < topN || m > top[0].m) {
          top.push({ m, r, g, b });
          top.sort((a, b) => a.m - b.m);
          if (top.length > topN) top.shift();
        }
      }
    }
    if (!top.length) return null;
    let r = 0, g = 0, b = 0;
    for (const p of top) { r += p.r; g += p.g; b += p.b; }
    const n = top.length;
    return [r / n, g / n, b / n];
  }

  /** 帧内容（去边框）逐通道透射 min/max 分位 */
  function frameTransmissionRange(f32, w, h, ratio) {
    ratio = ratio || 0.05;
    const xs = Math.max(1, Math.round(w * ratio));
    const ys = Math.max(1, Math.round(h * ratio));
    const lo = [1, 1, 1], hi = [0, 0, 0];
    for (let y = ys; y < h - ys; y++) {
      for (let x = xs; x < w - xs; x++) {
        const j = (y * w + x) * 3;
        for (let c = 0; c < 3; c++) {
          const v = f32[j + c];
          if (v < lo[c]) lo[c] = v;
          if (v > hi[c]) hi[c] = v;
        }
      }
    }
    return { lo, hi };
  }

  /**
   * 估计输入 gamma：返回使帧内密度范围(99%分位, 三通道均值)最接近 1.1 的 g。
   * 基于密度可线性缩放的性质：d_g = g·d_1（Dmin 同取边框 95% 分位的 g 次幂）。
   */
  function estimateInGamma(f32, w, h) {
    const ratio = 0.05;
    const xs = Math.max(1, Math.round(w * ratio));
    const ys = Math.max(1, Math.round(h * ratio));
    // 1) 边框 97% 分位（四边取最亮，同 borderPctl 逻辑；单次遍历收集）
    const s = [[], [], []];
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const bx = x < xs || x >= w - xs;
        const by = y < ys || y >= h - ys;
        if (!bx && !by) continue;
        const j = (y * w + x) * 3;
        s[0].push(f32[j]); s[1].push(f32[j + 1]); s[2].push(f32[j + 2]);
      }
    }
    if (s[0].length === 0) return 1;
    // 环形整体 97% 分位；遮挡严重时改用帧内高分位兜底（同 autoConfig 规则）
    let p95 = [percentile(s[0], 0.97, 1), percentile(s[1], 0.97, 1), percentile(s[2], 0.97, 1)];
    if (p95[0] < 0.02 || p95[1] < 0.02 || p95[2] < 0.02) return 1; // 边框黑 → 无法估计

    // 2) 帧内密度（g=1 语义，基于 p95 作为 Dmin），步长 2 采样加速
    const hist = [[], [], []];
    const step = w * h > 1e6 ? 2 : 1;
    for (let y = ys; y < h - ys; y += step) {
      for (let x = xs; x < w - xs; x += step) {
        const j = (y * w + x) * 3;
        for (let c = 0; c < 3; c++) {
          hist[c].push(dens(f32[j + c], p95[c]));
        }
      }
    }
    const pct99 = hist.map((arr) => percentile(arr, 0.99, 4));
    // 3) 候选 g：d_g = g * d_1，选三通道均值最接近目标 0.85 的
    //    （目标偏低：高 gamma 会放大暗部噪声；线性恢复模式下密度与 Dref 同缩放，
    //      gamma 估计误差不影响色调，只影响噪声与量化）
    const candidates = [0.6, 0.8, 1.0, 1.4, 1.8, 2.2, 2.6, 3.0];
    let best = 1, bestScore = Infinity;
    for (const g of candidates) {
      const mean = (pct99[0] + pct99[1] + pct99[2]) / 3 * g;
      const score = Math.abs(mean - 0.85);
      if (score < bestScore) { bestScore = score; best = g; }
    }
    return best;
  }

  /**
   * 自动分析负片扫描，返回建议参数（与 pipeline.processNegative 的参数对象同构）
   * @param {Float32Array} f32  RGB 交错（扫描输出，可为 gamma 编码）
   * @param {number} w
   * @param {number} h
   * @param {Object} [opts]
   * @returns {Object}
   */
  function autoConfig(f32, w, h, opts) {
    opts = opts || {};

    // 0) 输入 gamma：默认自动估计；调用者可指定（测试/已知扫描设置时）
    const inGamma = opts.inGamma != null ? opts.inGamma : estimateInGamma(f32, w, h);
    const lin = new Float32Array(f32.length);
    for (let i = 0; i < f32.length; i++) {
      lin[i] = Math.pow(clamp(f32[i], 0, 1), inGamma);
    }

    // 1) 基色 Dmin：四边高分位取最亮边；边框全被片夹挡住时用帧内最亮簇兜底。
    //    替换比较在密度域（g 空间幂变换会放大透射比值差异）：
    //    边框估计与帧内簇的密度差 > 0.05（≈12% 透射）才认为该通道边框被挡。
    let dmin = borderPctl(lin, w, h, 0.05, 0.97);
    const frameHi = frameBrightestCluster(lin, w, h, 0.05);
    if (dmin && frameHi) {
      // 边框比帧内簇明显更暗（密度差 > 0.05）→ 该通道边框被片夹遮挡，改用帧内簇
      for (let c = 0; c < 3; c++) {
        const dB = dens(dmin[c], 1);
        const dF = dens(frameHi[c], 1);
        if (dB - dF > 0.05) dmin[c] = frameHi[c];
      }
    } else if (frameHi) {
      dmin = frameHi.slice();
    }
    if (!dmin || dmin[0] < 0.02) dmin = [1, 1, 1]; // 彻底无基色可寻 → 保守

    // 2) 帧内透射范围 → negfix8 逐通道反差系数（密度空间乘数）
    const range = frameTransmissionRange(lin, w, h, 0.05);
    const lr = Math.log(range.hi[0] / Math.max(range.lo[0], EPS));
    let e = [1, 1, 1];
    if (lr > 1e-4) {
      for (let c = 1; c < 3; c++) {
        const lc = Math.log(range.hi[c] / Math.max(range.lo[c], EPS));
        e[c] = clamp(lc / lr, 0.5, 2);
      }
    }

    // 3) 自动灰点：帧内密度范围的相对中点簇 → 白平衡增益
    const grey = autoGrey(lin, w, h, dmin, 0.05);
    const wb = [1, 1, 1];
    let greyDensity = null;
    if (grey) {
      greyDensity = [dens(grey[0], dmin[0]) * e[0], dens(grey[1], dmin[1]) * e[1], dens(grey[2], dmin[2]) * e[2]];
      const t = Math.min(greyDensity[0], greyDensity[1], greyDensity[2]);
      if (t > 1e-3) {
        for (let c = 0; c < 3; c++) wb[c] = clamp(t / greyDensity[c], 0.5, 2);
      }
    }

    // 4) 帧内最密处（99% 分位）→ 高光归一化参考 Dref（线性恢复用）
    const dmax = frameDensityMax(lin, w, h, dmin, 0.05, 0.99);
    const Dref = dmax ? Math.max(0.4, (dmax[0] + dmax[1] + dmax[2]) / 3) : 1.2;

    return {
      mode: 'c41',
      Dmin: dmin,
      wb: wb,
      chanGamma: e,
      chanOffset: [0, 0, 0],
      exposure: 0,
      gamma: 2.2,
      contrast: 0,
      saturation: 1,
      temp: 0,
      tint: 0,
      blackClip: 0,
      whiteClip: 0,
      blackOffset: 0,
      sharpen: 0,
      inGamma,
      printMode: 'linear',
      Dref,
      _meta: { dmin, wb, chanGamma: e, chanOffset: [0, 0, 0], grey, greyDensity, dmax, inGamma, Dref },
    };
  }

  /**
   * 自动灰点：帧内密度落在 [minD, maxD] 相对中点附近、且色度最接近中性的像素簇。
   * 纯"密度中点簇"会被带色彩块劫持（如肤色块的密度恰好在中点附近），
   * 因此在中点附近进一步按密度空间色度差排序，取最中性的子簇平均
   * （场景暗部/中性区通常是灰点的最佳来源）。
   */
  function autoGrey(f32, w, h, dmin, ratio) {
    ratio = ratio || 0.05;
    const xs = Math.max(1, Math.round(w * ratio));
    const ys = Math.max(1, Math.round(h * ratio));
    // 1) 收集密度并求 1%/99% 分位（密度范围）
    const densArr = [];
    const step = w * h > 1e6 ? 2 : 1;
    for (let y = ys; y < h - ys; y += step) {
      for (let x = xs; x < w - xs; x += step) {
        const j = (y * w + x) * 3;
        let ds = 0;
        for (let c = 0; c < 3; c++) ds += dens(f32[j + c], dmin[c]);
        densArr.push(ds / 3);
      }
    }
    if (!densArr.length) return null;
    const loD = percentile(densArr, 0.01, 4);
    const hiD = percentile(densArr, 0.99, 4);
    const range = Math.max(hiD - loD, 0.1);
    const target = loD + range * 0.5;
    if (!isFinite(target)) return null;
    const tol = Math.max(0.05, range * 0.12);
    // 2) 收集候选（密度近中点），记录每像素密度色度差
    const cands = [];
    for (let y = ys; y < h - ys; y += step) {
      for (let x = xs; x < w - xs; x += step) {
        const j = (y * w + x) * 3;
        const gd = [dens(f32[j], dmin[0]), dens(f32[j + 1], dmin[1]), dens(f32[j + 2], dmin[2])];
        const dAvg = (gd[0] + gd[1] + gd[2]) / 3;
        if (Math.abs(dAvg - target) < tol) {
          cands.push({ chroma: Math.max(gd[0], gd[1], gd[2]) - Math.min(gd[0], gd[1], gd[2]), r: f32[j], g: f32[j + 1], b: f32[j + 2] });
        }
      }
    }
    if (!cands.length) return null;
    // 3) 取色度最中性的前 20%（至少 16 个像素）
    cands.sort((a, b) => a.chroma - b.chroma);
    const take = Math.min(cands.length, Math.max(16, Math.floor(cands.length * 0.2)));
    let ar = 0, ag = 0, ab = 0;
    for (let i = 0; i < take; i++) { ar += cands[i].r; ag += cands[i].g; ab += cands[i].b; }
    return [ar / take, ag / take, ab / take];
  }

  /** 帧内（去边框）每通道密度 p 分位，以 dmin 为基准 */
  function frameDensityMax(f32, w, h, dmin, ratio, p) {
    ratio = ratio || 0.05;
    p = p != null ? p : 0.99;
    const xs = Math.max(1, Math.round(w * ratio));
    const ys = Math.max(1, Math.round(h * ratio));
    const step = w * h > 1e6 ? 2 : 1;
    const hist = [[], [], []];
    for (let y = ys; y < h - ys; y += step) {
      for (let x = xs; x < w - xs; x += step) {
        const j = (y * w + x) * 3;
        for (let c = 0; c < 3; c++) hist[c].push(dens(f32[j + c], dmin[c]));
      }
    }
    if (!hist[0].length) return null;
    return hist.map((arr) => percentile(arr, p, 4));
  }

  return { autoConfig, borderPctl, frameBrightestCluster, autoGrey, frameTransmissionRange, frameDensityMax, estimateInGamma };
});
