/* ============================================================================
 * gamma 校准：对比不同输入 gamma 的管线输出与 Lightroom 处理结果
 * 在浏览器页面内运行（页面已加载 pipeline.js / autoconfig.js / tiff.js），
 * 通过 CDP 执行，统计亮度直方图分位数对比。
 * ========================================================================== */
const CDP_PORT = 9222;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class CDP {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); }
  static async connect(url) {
    const ws = new WebSocket(url);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    const c = new CDP(ws);
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && c.pending.has(msg.id)) {
        const { res, rej } = c.pending.get(msg.id);
        c.pending.delete(msg.id);
        msg.error ? rej(new Error(msg.error.message)) : res(msg.result);
      }
    };
    return c;
  }
  send(method, params = {}) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((res, rej) => this.pending.set(id, { res, rej }));
  }
  async eval(expr) {
    const r = await this.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error('eval exception: ' + JSON.stringify(r.exceptionDetails.exception && r.exceptionDetails.exception.description));
    return r.result.value;
  }
}

const TIF = '/Users/zyh/Downloads/tiftest/IMG3108.tif';
const LR = '/Users/zyh/Downloads/tiftest/完成/IMG3108.jpg';

async function main() {
  const targets = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
  const page = targets.find((t) => t.type === 'page');
  const c = await CDP.connect(page.webSocketDebuggerUrl);
  await c.send('Page.enable');
  await c.send('Runtime.enable');
  await c.send('Page.navigate', { url: 'http://127.0.0.1:8765/' });
  await sleep(2500);

  const result = await c.eval(`(async () => {
    const hist = (f32, n) => {
      const h = new Float32Array(256);
      for (let i = 0; i < f32.length; i += 3) {
        const l = 0.2126 * f32[i] + 0.7152 * f32[i+1] + 0.0722 * f32[i+2];
        h[Math.min(255, (l * 256) | 0)]++;
      }
      const total = n;
      const pct = (p) => {
        const t = p * total; let acc = 0;
        for (let i = 0; i < 256; i++) { acc += h[i]; if (acc >= t) return (i + 0.5) / 256; }
        return 1;
      };
      let sum = 0; for (let i = 0; i < 256; i++) sum += h[i] * (i / 255);
      return { mean: sum / total, p10: pct(0.1), p50: pct(0.5), p90: pct(0.9), p99: pct(0.99) };
    };

    // 1) Lightroom 参照
    const lrResp = await fetch('demo/kodak-test/IMG3108.jpg');
    const out = {};
    const lrBlob = await lrResp.blob();
    const lrBmp = await createImageBitmap(lrBlob);
    const lrC = document.createElement('canvas');
    lrC.width = 800; lrC.height = Math.round(lrBmp.height / lrBmp.width * 800);
    const lrCtx = lrC.getContext('2d');
    lrCtx.drawImage(lrBmp, 0, 0, lrC.width, lrC.height);
    const lrD = lrCtx.getImageData(0, 0, lrC.width, lrC.height).data;
    const lrF = new Float32Array(lrD.length / 4 * 3);
    for (let i = 0, j = 0; i < lrD.length; i += 4, j += 3) { lrF[j] = lrD[i]/255; lrF[j+1] = lrD[i+1]/255; lrF[j+2] = lrD[i+2]/255; }
    out.LR = hist(lrF, lrC.width * lrC.height);

    // 2) TIF 处理（各 gamma）
    const tifResp = await fetch('demo/kodak-test/IMG3108.tif');
    const tifBuf = await tifResp.arrayBuffer();
    const tif = await NegTiff.decodeTIFF(tifBuf);
    const pg = tif.pages[0];
    const w = pg.width, h = pg.height;
    // 缩小以提速（预览管线同样在缩略图上跑）
    const scale = Math.min(1, 1200 / Math.max(w, h));
    const tw = Math.round(w * scale), th = Math.round(h * scale);
    const small = new Float32Array(tw * th * 3);
    for (let y = 0; y < th; y++) for (let x = 0; x < tw; x++) {
      const sx = Math.min(w - 1, Math.round(x / scale)), sy = Math.min(h - 1, Math.round(y / scale));
      const s = (sy * w + sx) * 3, d = (y * tw + x) * 3;
      small[d] = pg.f32[s]; small[d+1] = pg.f32[s+1]; small[d+2] = pg.f32[s+2];
    }
    for (const g of [2.0, 2.2, 2.6, 3.0]) {
      const params = NegAutoConfig.autoConfig(small, tw, th);
      params.inGamma = g;
      // 重新按 g 线性化计算 Dmin（autoConfig 内部用估计的 gamma，这里手动重算密度空间参数）
      const lin = new Float32Array(small.length);
      for (let i = 0; i < small.length; i++) lin[i] = Math.pow(Math.min(Math.max(small[i], 0), 1), g);
      const dmin = NegAutoConfig.borderPctl(lin, tw, th, 0.05, 0.97);
      params.Dmin = dmin || [1, 1, 1];
      const processed = NegPipeline.processNegative(small, tw, th, params);
      out['g=' + g] = hist(processed, tw * th);
    }
    return out;
  })()`);

  console.log('Lightroom 参照: ', JSON.stringify(result.LR));
  for (const g of [2.0, 2.2, 2.6, 3.0]) {
    const r = result['g=' + g];
    console.log(`g=${g}: mean=${r.mean.toFixed(3)} p10=${r.p10.toFixed(3)} p50=${r.p50.toFixed(3)} p90=${r.p90.toFixed(3)} p99=${r.p99.toFixed(3)}`);
  }
}

main().catch((e) => { console.error('失败:', e); process.exit(1); });
