/* ============================================================================
 * main.js — 负片去色罩工作室 UI 主逻辑（支持批量导入/独立参数/批量导出）
 * 依赖: js/pipeline.js (NegPipeline), js/autoconfig.js (NegAutoConfig), js/tiff.js (NegTiff)
 * ========================================================================== */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const canvas = $('viewer');
  const ctx = canvas.getContext('2d');
  const off = document.createElement('canvas');
  const offCtx = off.getContext('2d');
  const MAX_PREVIEW = 1400; // 预览最长边（交互流畅度与画质折中）

  const state = {
    items: [],          // [{id, file, name, w, h, params, transform, thumb}]
    currentId: null,
    current: null,      // {itemId, baseF32, baseW, baseH, f32, imgW, imgH, fullCanvas, preview, pW, pH, note}
    view: { scale: 1, tx: 0, ty: 0 },
    dpr: 1,
    pickMode: null,
    renderTimer: null,
    before: false,
    exporting: false,
    imgBuf: null,
    idSeq: 0,
  };

  const clamp = (x, lo, hi) => (x < lo ? lo : x > hi ? hi : x);
  const getItem = () => state.items.find((it) => it.id === state.currentId);
  const deepCloneParams = (p) => JSON.parse(JSON.stringify(p));

  /* ================= 图像解码 ================= */

  /** 解码单个文件 → {w, h, f32, note}（TIFF 走纯 JS 解码器，其余走浏览器解码） */
  async function decodeImageFile(file) {
    const isTif = /\.tiff?$/i.test(file.name) || file.type === 'image/tiff';
    let w, h, f32, note = '';
    if (isTif) {
      const buf = await file.arrayBuffer();
      const res = await NegTiff.decodeTIFF(buf);
      const pg = res.pages[0];
      w = pg.width; h = pg.height; f32 = pg.f32;
      note = `TIFF ${pg.bitsPerSample}-bit` +
        (res.pageCount > 1 ? ` · 共${res.pageCount}页，取第1页` : '') +
        (res.warnings.length ? ' · ' + res.warnings.join('; ') : '');
    } else {
      let bmp;
      try { bmp = await createImageBitmap(file, { imageOrientation: 'from-image' }); }
      catch (e) { bmp = await createImageBitmap(file); }
      w = bmp.width; h = bmp.height;
      const c = document.createElement('canvas');
      c.width = w; c.height = h;
      const cctx = c.getContext('2d', { willReadFrequently: true });
      cctx.drawImage(bmp, 0, 0);
      if (bmp.close) bmp.close();
      const data = cctx.getImageData(0, 0, w, h).data;
      f32 = new Float32Array(w * h * 3);
      for (let i = 0, j = 0; i < data.length; i += 4, j += 3) {
        f32[j] = data[i] / 255;
        f32[j + 1] = data[i + 1] / 255;
        f32[j + 2] = data[i + 2] / 255;
      }
    }
    return { w, h, f32, note };
  }

  /** 全分辨率 → 预览 f32 + 缩略图 dataURL */
  function buildPreviewFrom(f32, w, h) {
    const scale = Math.min(1, MAX_PREVIEW / Math.max(w, h));
    const pW = Math.max(1, Math.round(w * scale));
    const pH = Math.max(1, Math.round(h * scale));
    const pc = document.createElement('canvas');
    pc.width = pW; pc.height = pH;
    const pctx = pc.getContext('2d', { willReadFrequently: true });
    pctx.imageSmoothingEnabled = true;
    pctx.imageSmoothingQuality = 'high';
    const fc = document.createElement('canvas');
    fc.width = w; fc.height = h;
    putFloatToCanvas(fc, f32, w, h);
    pctx.drawImage(fc, 0, 0, pW, pH);
    const data = pctx.getImageData(0, 0, pW, pH).data;
    const preview = new Float32Array(pW * pH * 3);
    for (let i = 0, j = 0; i < data.length; i += 4, j += 3) {
      preview[j] = data[i] / 255; preview[j + 1] = data[i + 1] / 255; preview[j + 2] = data[i + 2] / 255;
    }
    // 缩略图（96px 最长边）
    const tw = Math.min(96, pW), th = Math.round(pH * tw / pW);
    const tc = document.createElement('canvas');
    tc.width = tw; tc.height = th;
    tc.getContext('2d').drawImage(pc, 0, 0, tw, th);
    return { preview, pW, pH, thumb: tc.toDataURL('image/jpeg', 0.7) };
  }

  /* ================= 批量导入 ================= */

  async function loadFiles(files) {
    const list = Array.from(files).filter((f) => f && (/\.tiff?$/i.test(f.name) || !f.type || f.type.startsWith('image/')));
    if (!list.length) return;
    const firstOfBatch = state.items.length === 0;
    const $list = $('file-list');
    const statusEl = $('batch-status');
    // 逐张处理：解码 → 预览 → 自动分析 → 缩略图；仅最后一张保留全分辨率
    for (let i = 0; i < list.length; i++) {
      const file = list[i];
      statusEl.textContent = `导入中 ${i + 1}/${list.length}: ${file.name}`;
      try {
        const dec = await decodeImageFile(file);
        const itemId = 'it' + (++state.idSeq);
        const item = {
          id: itemId, file, name: file.name,
          w: dec.w, h: dec.h,
          params: null, transform: { rot: 0, flipH: false, flipV: false },
          thumb: null,
        };
        // 生成预览（当前张若保留全分辨率则直接建）
        const isLast = i === list.length - 1;
        const { preview, pW, pH, thumb } = buildPreviewFrom(dec.f32, dec.w, dec.h);
        item.thumb = thumb;
        item.params = NegAutoConfig.autoConfig(preview, pW, pH);
        state.items.push(item);
        const li = makeListItem(item);
        $list.appendChild(li);

        if (isLast && (firstOfBatch || state.items.length === list.length)) {
          // 建立当前项（保留全分辨率）
          state.currentId = itemId;
          state.current = buildCurrent(itemId, dec.w, dec.h, dec.f32, dec.note);
          applyTransformToCurrent();
          $('drop-hint').classList.add('hidden');
          fitView();
          render();
          updateButtons();
          updateStatus();
        }
        await nextFrame(); // 让出主线程：进度可见、UI 不冻结
      } catch (e) {
        statusEl.textContent = `导入失败 ${file.name}: ${e.message}`;
        console.error('导入失败', file.name, e);
      }
    }
    statusEl.textContent = '';
    renderList();
    syncSliders();
    if (state.items.length) updateStatus();
  }

  /** 为 item 建立全分辨率数据（含变换重放 + 预览） */
  function buildCurrent(itemId, w, h, f32, note) {
    return {
      itemId,
      baseF32: f32, baseW: w, baseH: h,
      f32, imgW: w, imgH: h,
      fullCanvas: null, preview: null, pW: 0, pH: 0,
      note: note || '',
    };
  }

  /** 根据 item.transform 重放变换到 current */
  function applyTransformToCurrent() {
    const item = getItem();
    if (!item || !state.current) return;
    const t = item.transform;
    let f = state.current.baseF32, w = state.current.baseW, h = state.current.baseH;
    if (t.flipH) f = flip(f, w, h, 'h');
    if (t.flipV) f = flip(f, w, h, 'v');
    for (let i = 0; i < t.rot; i++) { f = rotateCW(f, w, h); const tmp = w; w = h; h = tmp; }
    state.current.f32 = f;
    state.current.imgW = w;
    state.current.imgH = h;
    state.current.fullCanvas = document.createElement('canvas');
    state.current.fullCanvas.width = w;
    state.current.fullCanvas.height = h;
    putFloatToCanvas(state.current.fullCanvas, f, w, h);
    // 预览
    const scale = Math.min(1, MAX_PREVIEW / Math.max(w, h));
    state.current.pW = Math.max(1, Math.round(w * scale));
    state.current.pH = Math.max(1, Math.round(h * scale));
    const pc = document.createElement('canvas');
    pc.width = state.current.pW; pc.height = state.current.pH;
    const pctx = pc.getContext('2d', { willReadFrequently: true });
    pctx.imageSmoothingEnabled = true;
    pctx.imageSmoothingQuality = 'high';
    pctx.drawImage(state.current.fullCanvas, 0, 0, state.current.pW, state.current.pH);
    const data = pctx.getImageData(0, 0, state.current.pW, state.current.pH).data;
    const preview = new Float32Array(state.current.pW * state.current.pH * 3);
    for (let i = 0, j = 0; i < data.length; i += 4, j += 3) {
      preview[j] = data[i] / 255; preview[j + 1] = data[i + 1] / 255; preview[j + 2] = data[i + 2] / 255;
    }
    state.current.preview = preview;
  }

  /** 切换到指定项（惰性解码全分辨率） */
  async function switchTo(itemId) {
    const item = state.items.find((it) => it.id === itemId);
    if (!item) return;
    if (state.current && state.current.itemId === itemId) {
      state.currentId = itemId;
      renderList();
      syncSliders();
      render();
      updateStatus();
      return;
    }
    state.currentId = itemId;
    renderList();
    $('status-text').textContent = `解码 ${item.name} …`;
    const dec = await decodeImageFile(item.file);
    if (state.currentId !== itemId) return; // 已切换走
    state.current = buildCurrent(itemId, dec.w, dec.h, dec.f32, dec.note);
    applyTransformToCurrent();
    $('drop-hint').classList.add('hidden');
    fitView();
    render();
    syncSliders();
    updateButtons();
    updateStatus();
  }

  function removeItem(itemId) {
    const idx = state.items.findIndex((it) => it.id === itemId);
    if (idx < 0) return;
    state.items.splice(idx, 1);
    if (state.current && state.current.itemId === itemId) {
      state.current = null;
      if (state.items.length) {
        const next = state.items[Math.max(0, idx - 1)];
        switchTo(next.id);
      } else {
        state.currentId = null;
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.fillStyle = '#14161a';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        $('drop-hint').classList.remove('hidden');
        updateButtons();
        updateStatus();
      }
    }
    renderList();
  }

  /* ================= 列表 UI ================= */

  function makeListItem(item) {
    const li = document.createElement('div');
    li.className = 'file-item';
    li.dataset.id = item.id;
    const img = document.createElement('img');
    img.src = item.thumb || '';
    const info = document.createElement('div');
    info.className = 'fi-info';
    const name = document.createElement('span');
    name.className = 'fi-name';
    name.textContent = item.name;
    name.title = item.name;
    const meta = document.createElement('span');
    meta.className = 'fi-meta';
    meta.textContent = `${item.w}×${item.h}`;
    info.appendChild(name);
    info.appendChild(meta);
    const del = document.createElement('button');
    del.className = 'fi-del';
    del.textContent = '×';
    del.title = '移除';
    del.addEventListener('click', (e) => {
      e.stopPropagation();
      removeItem(item.id);
    });
    li.appendChild(img);
    li.appendChild(info);
    li.appendChild(del);
    li.addEventListener('click', () => {
      if (!state.exporting) switchTo(item.id);
    });
    return li;
  }

  function renderList() {
    const $list = $('file-list');
    const $sec = $('batch-sec');
    if (state.items.length > 1) {
      $sec.style.display = '';
      $sec.querySelector('#batch-count').textContent = `(${state.items.length})`;
      // 重建列表（简单可靠）
      while ($list.firstChild) $list.removeChild($list.firstChild);
      for (const it of state.items) {
        const li = makeListItem(it);
        if (it.id === state.currentId) li.classList.add('active');
        $list.appendChild(li);
      }
    } else {
      $sec.style.display = 'none';
    }
  }

  /* ================= 参数 ================= */

  const DEFAULT_PARAMS = {
    mode: 'c41', Dmin: [1, 1, 1], wb: [1, 1, 1],
    chanGamma: [1, 1, 1], chanOffset: [0, 0, 0],
    exposure: 0, gamma: 2.2, contrast: 0, saturation: 1,
    temp: 0, tint: 0, blackClip: 0, whiteClip: 0, blackOffset: 0, sharpen: 0,
    inGamma: 1, printMode: 'linear', Dref: 1.2,
  };

  function currentParams() {
    const item = getItem();
    return item ? item.params : null;
  }

  function runAutoAnalysis() {
    const item = getItem();
    if (!item || !state.current) return;
    const p = NegAutoConfig.autoConfig(state.current.preview, state.current.pW, state.current.pH);
    item.params = Object.assign({}, DEFAULT_PARAMS, p);
    syncSliders();
    const m = p._meta;
    const fmt = (a) => a.map(v => v.toFixed(3)).join(' / ');
    $('auto-info').innerHTML =
      `<b>输入Gamma</b>: ${m.inGamma.toFixed(2)}（Nikon Scan 等常输出 gamma 编码）<br>` +
      `<b>基色 Dmin</b> (R/G/B): ${fmt(m.dmin)}<br>` +
      (m.grey ? `<b>灰点</b>: ${fmt(m.grey)}<br>` : '<b>灰点</b>: 未找到<br>') +
      `<b>反差系数</b>: ${fmt(m.chanGamma)}<br>` +
      (m.dmax ? `<b>密度范围</b>: ${fmt(m.dmax)}` : '') +
      (m.Dref ? `<br><b>高光密度 Dref</b>: ${m.Dref.toFixed(2)}` : '');
  }

  function setParam(path, v) {
    const item = getItem();
    if (!item) return;
    const parts = path.split('.');
    let obj = item.params;
    for (let i = 0; i < parts.length - 1; i++) obj = obj[parts[i]];
    obj[parts[parts.length - 1]] = v;
  }

  function fmtValue(param, v) {
    if (param === 'exposure' || param.startsWith('chanOffset')) return v.toFixed(2) + ' EV';
    if (param === 'gamma' || param === 'saturation' || param === 'inGamma' || param === 'Dref' || param.startsWith('chanGamma')) return v.toFixed(2);
    if (param === 'blackClip' || param === 'whiteClip' || param === 'blackOffset') return v.toFixed(2);
    return String(Math.round(v));
  }

  function syncSliders() {
    const p = currentParams();
    if (!p) return;
    document.querySelectorAll('.ctl[data-param]').forEach((ctl) => {
      const parts = ctl.dataset.param.split('.');
      let v = p;
      for (const k of parts) v = v[k];
      if (typeof v !== 'number') return;
      ctl.querySelector('input').value = v;
      ctl.querySelector('.val').textContent = fmtValue(parts[0], v);
    });
    // 印相曲线按钮状态
    document.querySelectorAll('#printmode-seg button').forEach((b) => {
      b.classList.toggle('active', b.dataset.pm === p.printMode);
    });
  }

  /** 当前参数应用到全部（同卷扫描统一处理） */
  function applyToAll() {
    const src = currentParams();
    if (!src) return;
    const clone = deepCloneParams(src);
    delete clone._meta;
    for (const it of state.items) it.params = deepCloneParams(clone);
    render();
    $('batch-status').textContent = `已应用到全部 ${state.items.length} 张`;
  }

  /* ================= 渲染 ================= */

  // 交互降采样：拖动滑块/平移/缩放期间用半分辨率渲染（流畅），
  // 静止 250ms 后自动恢复全分辨率。
  const INTERACT_MIN = 1000; // preview 最长边超过该值才启用交互降采样
  let interactTimer = null;

  function setInteractive() {
    if (state.current && Math.max(state.current.pW, state.current.pH) > INTERACT_MIN) {
      state.interactive = true;
      state.interactBuf = null;
      clearTimeout(interactTimer);
      interactTimer = setTimeout(() => {
        state.interactive = false;
        state.interactBuf = null;
        render();
      }, 250);
    }
    scheduleRender();
  }

  /** 2×2 box 降采样 */
  function downsampleHalf(f32, w, h) {
    const nw = w >> 1, nh = h >> 1;
    const out = new Float32Array(nw * nh * 3);
    const inv = 0.25;
    for (let y = 0; y < nh; y++) {
      const y0 = y * 2, y1 = y0 + 1;
      for (let x = 0; x < nw; x++) {
        const x0 = x * 2, x1 = x0 + 1;
        const d = (y * nw + x) * 3;
        const j00 = (y0 * w + x0) * 3, j01 = (y0 * w + x1) * 3;
        const j10 = (y1 * w + x0) * 3, j11 = (y1 * w + x1) * 3;
        for (let c = 0; c < 3; c++) {
          out[d + c] = (f32[j00 + c] + f32[j01 + c] + f32[j10 + c] + f32[j11 + c]) * inv;
        }
      }
    }
    return { f32: out, w: nw, h: nh };
  }

  // rAF 合并调度：拖动滑块/平移时每帧最多渲染一次（取最新状态，不积压）
  function scheduleRender() {
    if (state.renderQueued) return;
    state.renderQueued = true;
    requestAnimationFrame(() => {
      state.renderQueued = false;
      render();
    });
  }

  function render() {
    const item = getItem();
    if (!item || !state.current) return;
    let { preview, pW, pH } = state.current;
    // 交互期间降采样渲染
    if (state.interactive) {
      if (!state.interactBuf) state.interactBuf = downsampleHalf(preview, pW, pH);
      preview = state.interactBuf.f32;
      pW = state.interactBuf.w;
      pH = state.interactBuf.h;
    }
    if (state.before) {
      drawToViewer(preview, pW, pH, null);
    } else {
      const out = NegPipeline.processNegative(preview, pW, pH, item.params);
      const hist = drawToViewer(out, pW, pH);
      drawHistogram(hist, pW, pH);
    }
  }

  /**
   * 绘制到查看器并返回直方图（转换循环顺带统计，省一次全遍历）。
   * @returns {{ch: Float32Array[3], luma: Float32Array, total: number}|null}
   */
  function drawToViewer(f32, w, h, histOut) {
    const v = state.view;
    const dpr = state.dpr || 1;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#14161a';
    ctx.fillRect(0, 0, canvas.clientWidth, canvas.clientHeight);
    if (w !== off.width || h !== off.height) { off.width = w; off.height = h; }
    const needBuf = !state.imgBuf || state.imgBuf.length !== w * h * 4;
    if (needBuf) state.imgBuf = new Uint8ClampedArray(w * h * 4);
    const buf = state.imgBuf;
    // histOut: undefined → 统计直方图；null → 不统计（如 before 原图对比）
    const hist = histOut === undefined
      ? { ch: [new Float32Array(256), new Float32Array(256), new Float32Array(256)], luma: new Float32Array(256), total: 0 }
      : histOut;
    if (hist) {
      const h0 = hist.ch[0], h1 = hist.ch[1], h2 = hist.ch[2], hl = hist.luma;
      for (let i = 0, j = 0; i < f32.length; i += 3, j += 4) {
        const r = f32[i], g = f32[i + 1], b = f32[i + 2];
        buf[j] = r * 255;
        buf[j + 1] = g * 255;
        buf[j + 2] = b * 255;
        buf[j + 3] = 255;
        h0[(r * 255) | 0]++;
        h1[(g * 255) | 0]++;
        h2[(b * 255) | 0]++;
        hl[(0.2126 * r + 0.7152 * g + 0.0722 * b) * 255 | 0]++;
        hist.total++;
      }
    } else {
      for (let i = 0, j = 0; i < f32.length; i += 3, j += 4) {
        buf[j] = f32[i] * 255;
        buf[j + 1] = f32[i + 1] * 255;
        buf[j + 2] = f32[i + 2] * 255;
        buf[j + 3] = 255;
      }
    }
    offCtx.putImageData(new ImageData(buf, w, h), 0, 0);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    // 目标尺寸基于全分辨率（view.scale = 全分辨率像素→屏幕），源是降采样 preview
    ctx.drawImage(off, v.tx, v.ty, state.current.imgW * v.scale, state.current.imgH * v.scale);
    return hist;
  }

  function drawHistogram(hist, w, h) {
    const cv = $('histogram');
    const hctx = cv.getContext('2d');
    const W = cv.width, H = cv.height;
    hctx.fillStyle = '#101318';
    hctx.fillRect(0, 0, W, H);
    const colors = ['#e05555', '#4dbe6a', '#4d9de0'];
    let maxCount = 1;
    for (let c = 0; c < 3; c++) {
      for (let i = 0; i < 256; i++) {
        if (hist.ch[c][i] > maxCount) maxCount = hist.ch[c][i];
      }
    }
    hctx.globalAlpha = 0.55;
    hctx.lineWidth = 1;
    for (let c = 0; c < 3; c++) {
      hctx.strokeStyle = colors[c];
      hctx.beginPath();
      for (let i = 0; i < 256; i++) {
        const x = i / 256 * W;
        const y = H - Math.sqrt(hist.ch[c][i] / maxCount) * (H - 2) - 1;
        i === 0 ? hctx.moveTo(x, y) : hctx.lineTo(x, y);
      }
      hctx.stroke();
    }
    hctx.globalAlpha = 1;
  }

  /* ================= 视图（缩放/平移） ================= */

  function sizeCanvas() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = canvas.clientWidth || 1;
    const h = canvas.clientHeight || 1;
    state.dpr = dpr;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
  }

  function fitView() {
    if (!state.current) return;
    const vw = canvas.clientWidth || canvas.width;
    const vh = canvas.clientHeight || canvas.height;
    const s = Math.min(vw / state.current.imgW, vh / state.current.imgH) * 0.95;
    state.view.scale = s;
    state.view.tx = (vw - state.current.imgW * s) / 2;
    state.view.ty = (vh - state.current.imgH * s) / 2;
  }

  function zoomAt(mx, my, factor) {
    const v = state.view;
    const ns = clamp(v.scale * factor, 0.02, 40);
    const ix = (mx - v.tx) / v.scale;
    const iy = (my - v.ty) / v.scale;
    v.scale = ns;
    v.tx = mx - ix * ns;
    v.ty = my - iy * ns;
  }

  /* ================= 吸管 ================= */

  function setPickButtons() {
    document.querySelectorAll('.btn.picker[data-pick]').forEach((b) => {
      b.classList.toggle('active', b.dataset.pick === state.pickMode);
    });
  }

  function pickFromEvent(ev) {
    const item = getItem();
    if (!item || !state.current) return;
    const rect = canvas.getBoundingClientRect();
    const mx = ev.clientX - rect.left;
    const my = ev.clientY - rect.top;
    const v = state.view;
    const ix = Math.round((mx - v.tx) / v.scale);
    const iy = Math.round((my - v.ty) / v.scale);
    if (ix < 0 || iy < 0 || ix >= state.current.imgW || iy >= state.current.imgH) return;
    // 全分辨率 7×7 平均取样
    const r = 3;
    let s = [0, 0, 0], n = 0;
    for (let dy = -r; dy <= r; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        const x = clamp(ix + dx, 0, state.current.imgW - 1);
        const y = clamp(iy + dy, 0, state.current.imgH - 1);
        const j = (y * state.current.imgW + x) * 3;
        s[0] += state.current.f32[j]; s[1] += state.current.f32[j + 1]; s[2] += state.current.f32[j + 2]; n++;
      }
    }
    s = s.map((v2) => v2 / n);
    const p = item.params;
    const dens = (u, d) => -Math.log10(Math.max(u, 1e-4) / Math.max(d, 1e-4));
    const fmt = (a) => `RGB ${a.map((x) => x.toFixed(3)).join(' / ')}`;

    if (state.pickMode === 'base') {
      p.Dmin = s.map((x) => Math.max(x, 0.005));
      $('pick-status').innerHTML = `基色已设为 ${fmt(s)}（此点印相后将接近纯黑）`;
    } else if (state.pickMode === 'grey') {
      const gd = [0, 1, 2].map((c) => dens(s[c], p.Dmin[c]) * p.chanGamma[c]);
      const t = Math.min(...gd);
      if (t <= 1e-4) {
        $('pick-status').innerHTML = '⚠ 该处比基色还亮（无法作灰点），请点在画面中间调区域';
        return;
      }
      p.wb = gd.map((d) => clamp(t / d, 0.3, 3));
      $('pick-status').innerHTML = `灰点已设 ${fmt(s)}，白平衡增益 ${p.wb.map((x) => x.toFixed(2)).join(' / ')}`;
    } else if (state.pickMode === 'high') {
      const printVals = [0, 1, 2].map((c) => 1 - Math.pow(10, -(dens(s[c], p.Dmin[c]) * p.chanGamma[c] * p.wb[c])));
      const pm = (printVals[0] + printVals[1] + printVals[2]) / 3;
      if (pm < 0.02) {
        $('pick-status').innerHTML = '⚠ 该处太暗（无法作高光），请点画面最亮处';
        return;
      }
      p.exposure = clamp(p.exposure + Math.log2(0.9 / pm), -3, 3);
      $('pick-status').innerHTML = `高光已设 ${fmt(s)}，曝光 → ${p.exposure.toFixed(2)} EV`;
    } else {
      return;
    }
    state.pickMode = null;
    setPickButtons();
    syncSliders();
    render();
  }

  /* ================= 导出 ================= */

  const nextFrame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

  /**
   * 全分辨率处理（分块执行，UI 不冻结；进度回调 0..1）。
   * 分块时管线跳过锐化，最后统一做 unsharp。
   */
  async function processFull(item, onProgress) {
    const { f32, imgW, imgH } = state.current;
    const out = new Float32Array(imgW * imgH * 3);
    const BLOCK = 400; // 每次处理的行数（~1.2M 像素/块）
    for (let y = 0; y < imgH; y += BLOCK) {
      NegPipeline.processNegative(f32, imgW, imgH, item.params, {
        out,
        rowStart: y,
        rowEnd: Math.min(imgH, y + BLOCK),
      });
      if (onProgress) onProgress(Math.min(0.99, (y + BLOCK) / imgH));
      await nextFrame();
    }
    if ((item.params.sharpen || 0) > 0) {
      NegPipeline.unsharpMask(out, imgW, imgH, (item.params.sharpen || 0) / 100 * 0.8);
    }
    return out;
  }

  async function exportCurrent(mime, ext) {
    const item = getItem();
    if (!item || !state.current || state.exporting) return;
    state.exporting = true;
    updateButtons();
    $('status-text').textContent = '正在全分辨率去色罩处理…';
    await nextFrame();
    try {
      const out = await processFull(item, (p) => {
        $('status-text').textContent = `全分辨率处理中 ${Math.round(p * 100)}%`;
      });
      putFloatToCanvas(state.current.fullCanvas, out, state.current.imgW, state.current.imgH);
      const blob = await new Promise((r) => state.current.fullCanvas.toBlob(r, mime, 0.95));
      const name = item.name.replace(/\.[^.]+$/, '');
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = name + '-去色罩' + ext;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    } catch (e) {
      alert('导出失败：' + e.message);
    }
    state.exporting = false;
    updateButtons();
    updateStatus();
  }

  /** 批量导出：逐张切换并导出（一次一张，控制内存） */
  async function exportAll(mime, ext) {
    if (state.exporting || !state.items.length) return;
    state.exporting = true;
    updateButtons();
    const origId = state.currentId;
    const statusEl = $('batch-status');
    let okCount = 0;
    try {
      for (let i = 0; i < state.items.length; i++) {
        const item = state.items[i];
        renderListActive(i);
        await switchTo(item.id);
        statusEl.textContent = `导出中 ${i + 1}/${state.items.length}: ${item.name}`;
        const out = await processFull(item, (p) => {
          statusEl.textContent = `导出中 ${i + 1}/${state.items.length}: ${item.name}（${Math.round(p * 100)}%）`;
        });
        putFloatToCanvas(state.current.fullCanvas, out, state.current.imgW, state.current.imgH);
        const blob = await new Promise((r) => state.current.fullCanvas.toBlob(r, mime, 0.95));
        const name = item.name.replace(/\.[^.]+$/, '');
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = name + '-去色罩' + ext;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 60000);
        okCount++;
        await nextFrame();
      }
      statusEl.textContent = `完成：${okCount}/${state.items.length} 张已导出`;
    } catch (e) {
      statusEl.textContent = '导出失败：' + e.message;
    }
    await switchTo(origId);
    state.exporting = false;
    updateButtons();
    updateStatus();
  }

  function renderListActive(idx) {
    const lis = $('file-list').children;
    for (let i = 0; i < lis.length; i++) {
      lis[i].classList.toggle('active', i === idx);
    }
  }

  /* ================= 变换 ================= */

  function rotateCW(f32, w, h) {
    const out = new Float32Array(f32.length);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const s = (y * w + x) * 3, d = (x * h + (h - 1 - y)) * 3;
        out[d] = f32[s]; out[d + 1] = f32[s + 1]; out[d + 2] = f32[s + 2];
      }
    }
    return out;
  }
  function flip(f32, w, h, axis) {
    const out = new Float32Array(f32.length);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const s = (y * w + x) * 3;
        const nx = axis === 'h' ? w - 1 - x : x;
        const ny = axis === 'v' ? h - 1 - y : y;
        const d = (ny * w + nx) * 3;
        out[d] = f32[s]; out[d + 1] = f32[s + 1]; out[d + 2] = f32[s + 2];
      }
    }
    return out;
  }

  function putFloatToCanvas(cv, f32, w, h) {
    const cctx = cv.getContext('2d');
    const buf = new Uint8ClampedArray(w * h * 4);
    for (let i = 0, j = 0; i < f32.length; i += 3, j += 4) {
      buf[j] = clamp(f32[i], 0, 1) * 255;
      buf[j + 1] = clamp(f32[i + 1], 0, 1) * 255;
      buf[j + 2] = clamp(f32[i + 2], 0, 1) * 255;
      buf[j + 3] = 255;
    }
    cctx.putImageData(new ImageData(buf, w, h), 0, 0);
  }

  function onTransform() {
    const item = getItem();
    if (!item || !state.current) return;
    applyTransformToCurrent();
    fitView();
    render();
    updateStatus();
  }

  /* ================= UI 事件 ================= */

  function updateButtons() {
    $('btn-export-png').disabled = !state.items.length || state.exporting;
    $('btn-export-jpg').disabled = !state.items.length || state.exporting;
    $('btn-export-all-png').disabled = state.items.length < 2 || state.exporting;
    $('btn-export-all-jpg').disabled = state.items.length < 2 || state.exporting;
    $('btn-apply-all').disabled = state.items.length < 2;
  }

  function updateStatus() {
    if (!state.items.length) {
      $('status-text').textContent = '未加载图片';
      return;
    }
    const item = getItem();
    if (!item || !state.current) return;
    const px = state.current.imgW * state.current.imgH;
    const idx = state.items.findIndex((it) => it.id === item.id);
    const total = state.items.length > 1 ? ` · ${idx + 1}/${state.items.length}` : '';
    $('status-text').textContent =
      `${item.name} · ${state.current.imgW}×${state.current.imgH} (${(px / 1e6).toFixed(1)}MP)` +
      (state.current.note ? ` · ${state.current.note}` : '') +
      total +
      (state.exporting ? ' · 处理中…' : '');
  }

  function bindUI() {
    // 文件
    $('btn-open').addEventListener('click', () => $('file-input').click());
    $('file-input').addEventListener('change', (e) => {
      if (e.target.files && e.target.files.length) loadFiles(e.target.files);
      e.target.value = '';
    });
    // 示例负片
    $('btn-demo').addEventListener('click', loadDemo);
    async function loadDemo() {
      const resp = await fetch('demo/negative-demo.png');
      const blob = await resp.blob();
      await loadFiles([new File([blob], 'negative-demo.png', { type: 'image/png' })]);
    }
    // 示例：尼康扫描仪 TIF（真实扫描件）
    $('btn-nikon').addEventListener('click', loadNikonDemo);
    async function loadNikonDemo() {
      const resp = await fetch(encodeURI('tif 示例/IMG3486.tif'));
      if (!resp.ok) throw new Error('未找到尼康示例文件: ' + resp.status);
      const blob = await resp.blob();
      await loadFiles([new File([blob], 'IMG3486.tif', { type: 'image/tiff' })]);
    }

    // 拖放（多文件）
    const wrap = $('viewer-wrap');
    wrap.addEventListener('dragover', (e) => { e.preventDefault(); });
    wrap.addEventListener('drop', (e) => {
      e.preventDefault();
      const fs = e.dataTransfer.files;
      if (fs && fs.length) loadFiles(fs);
    });
    // 粘贴
    window.addEventListener('paste', (e) => {
      const items = e.clipboardData && e.clipboardData.items;
      if (!items) return;
      const files = [];
      for (const it of items) {
        if (it.type.startsWith('image/')) {
          const f = it.getAsFile();
          if (f) files.push(f);
        }
      }
      if (files.length) loadFiles(files);
    });

    // 导出
    $('btn-export-png').addEventListener('click', () => exportCurrent('image/png', '.png'));
    $('btn-export-jpg').addEventListener('click', () => exportCurrent('image/jpeg', '.jpg'));
    $('btn-export-all-png').addEventListener('click', () => exportAll('image/png', '.png'));
    $('btn-export-all-jpg').addEventListener('click', () => exportAll('image/jpeg', '.jpg'));

    // 自动分析
    $('btn-auto').addEventListener('click', () => {
      if (!state.items.length) return;
      runAutoAnalysis();
      render();
    });

    // 参数应用到全部
    $('btn-apply-all').addEventListener('click', applyToAll);

    // 模式
    document.querySelectorAll('#mode-seg button').forEach((b) => {
      b.addEventListener('click', () => {
        document.querySelectorAll('#mode-seg button').forEach((x) => x.classList.toggle('active', x === b));
        const mode = b.dataset.mode;
        const item = getItem();
        if (!item || !state.current) return;
        if (mode === 'positive') {
          item.params = Object.assign({}, DEFAULT_PARAMS, { mode: 'positive' });
          $('auto-info').textContent = '正片模式：不做反转/去色罩，仅应用调整';
        } else if (mode === 'bw') {
          runAutoAnalysis();
          const p = item.params;
          p.mode = 'bw';
          const m = (p.Dmin[0] + p.Dmin[1] + p.Dmin[2]) / 3;
          p.Dmin = [m, m, m];
          p.wb = [1, 1, 1];
          p.chanGamma = [1, 1, 1];
          p.chanOffset = [0, 0, 0];
          $('auto-info').innerHTML = `黑白模式：基色密度 ${m.toFixed(3)}`;
        } else {
          runAutoAnalysis();
          item.params.mode = 'c41';
        }
        syncSliders();
        render();
      });
    });

    // 印相曲线（线性恢复 / 纸基）
    document.querySelectorAll('#printmode-seg button').forEach((b) => {
      b.addEventListener('click', () => {
        document.querySelectorAll('#printmode-seg button').forEach((x) => x.classList.toggle('active', x === b));
        const p = currentParams();
        if (p) p.printMode = b.dataset.pm;
        if (state.items.length) render();
      });
    });

    // 吸管
    document.querySelectorAll('.btn.picker[data-pick]').forEach((b) => {
      b.addEventListener('click', () => {
        if (!state.items.length) return;
        state.pickMode = state.pickMode === b.dataset.pick ? null : b.dataset.pick;
        setPickButtons();
        canvas.classList.toggle('picking', !!state.pickMode);
      });
    });
    canvas.addEventListener('click', pickFromEvent);

    // 滑块
    document.querySelectorAll('.ctl[data-param]').forEach((ctl) => {
      const path = ctl.dataset.param;
      const input = ctl.querySelector('input');
      input.addEventListener('input', () => {
        const v = parseFloat(input.value);
        setParam(path, v);
        ctl.querySelector('.val').textContent = fmtValue(path.split('.')[0], v);
        setInteractive();
      });
    });

    // 变换
    $('rot-cw').addEventListener('click', () => { if (getItem()) { getItem().transform.rot = (getItem().transform.rot + 1) % 4; onTransform(); } });
    $('rot-ccw').addEventListener('click', () => { if (getItem()) { getItem().transform.rot = (getItem().transform.rot + 3) % 4; onTransform(); } });
    $('flip-h').addEventListener('click', () => { if (getItem()) { getItem().transform.flipH = !getItem().transform.flipH; onTransform(); } });
    $('flip-v').addEventListener('click', () => { if (getItem()) { getItem().transform.flipV = !getItem().transform.flipV; onTransform(); } });

    // 查看器交互
    let dragging = null;
    canvas.addEventListener('mousedown', (e) => {
      if (state.pickMode) return;
      dragging = { x: e.clientX, y: e.clientY, tx: state.view.tx, ty: state.view.ty };
      canvas.classList.add('dragging');
    });
    window.addEventListener('mousemove', (e) => {
      if (!dragging) return;
      state.view.tx = dragging.tx + (e.clientX - dragging.x);
      state.view.ty = dragging.ty + (e.clientY - dragging.y);
      setInteractive();
    });
    window.addEventListener('mouseup', () => {
      dragging = null;
      canvas.classList.remove('dragging');
    });
    canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      if (!state.current) return;
      const rect = canvas.getBoundingClientRect();
      zoomAt(e.clientX - rect.left, e.clientY - rect.top, e.deltaY < 0 ? 1.15 : 1 / 1.15);
      setInteractive();
    }, { passive: false });
    canvas.addEventListener('dblclick', () => { if (state.current) { fitView(); render(); } });

    // 空格 = 原图对比
    window.addEventListener('keydown', (e) => {
      if (e.code === 'Space' && !e.repeat) {
        e.preventDefault();
        state.before = true;
        $('before-label').classList.remove('hidden');
        render();
      }
      if (e.code === 'Equal' && state.current) { // +
        const rect = canvas.getBoundingClientRect();
        zoomAt(rect.width / 2, rect.height / 2, 1.25);
        render();
      }
      if (e.code === 'Minus' && state.current) {
        const rect = canvas.getBoundingClientRect();
        zoomAt(rect.width / 2, rect.height / 2, 1 / 1.25);
        render();
      }
    });
    window.addEventListener('keyup', (e) => {
      if (e.code === 'Space') {
        state.before = false;
        $('before-label').classList.add('hidden');
        render();
      }
    });

    window.addEventListener('resize', () => {
      sizeCanvas();
      if (state.current) { fitView(); render(); }
    });
  }

  sizeCanvas();
  bindUI();

  // 调试/测试钩子
  window.addEventListener('error', (e) => { window.__nsErr = (window.__nsErr ? window.__nsErr + '; ' : '') + e.message; });
  window.__nsState = () => {
    const item = getItem();
    return {
      loaded: !!state.current && state.items.length > 0,
      count: state.items.length,
      currentIndex: state.items.findIndex((it) => it.id === state.currentId),
      imgW: state.current ? state.current.imgW : 0,
      imgH: state.current ? state.current.imgH : 0,
      pW: state.current ? state.current.pW : 0,
      pH: state.current ? state.current.pH : 0,
      err: window.__nsErr || null,
      params: item ? item.params : null,
    };
  };

  // ?demo=1 自动加载示例负片（冒烟测试 & 快速体验）
  if (location.search.includes('demo')) {
    setTimeout(() => $('btn-demo').click(), 300);
  }
})();
