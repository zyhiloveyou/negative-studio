/* ============================================================================
 * 浏览器端到端冒烟测试：用 CDP 驱动 headless Chrome
 * 1. 打开应用 (?demo=1) → 等待自动加载示例负片
 * 2. 读取页面状态（错误、参数、尺寸）
 * 3. 从 viewer canvas 采样关键像素验证去色罩结果
 * 用法：先启动 Chrome --remote-debugging-port=9222，再 node test/browser.test.mjs
 * ========================================================================== */
const CDP_PORT = 9222;

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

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

async function main() {
  // 找到页面 target
  const targets = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
  const page = targets.find((t) => t.type === 'page');
  if (!page) throw new Error('no page target');
  const c = await CDP.connect(page.webSocketDebuggerUrl);
  await c.send('Page.enable');
  await c.send('Runtime.enable');

  await c.send('Page.navigate', { url: 'http://127.0.0.1:8765/?demo=1' });
  await sleep(4000); // 等待加载 + 自动分析 + 渲染（真实时间）

  const st = await c.eval('window.__nsState ? window.__nsState() : null');
  console.log('页面状态:', JSON.stringify(st, null, 1));
  if (!st || !st.loaded) {
    console.error('✗ 页面未加载图片');
    process.exit(1);
  }

  // 从 viewer canvas 采样（图像显示在 viewer 内，坐标通过 view 变换反算）
  const samples = await c.eval(`(() => {
    const cv = document.getElementById('viewer');
    const ctx = cv.getContext('2d');
    const s = window.__nsState();
    const imgW = s.imgW, imgH = s.imgH;
    // 通过状态里的 view 参数计算显示位置（无法直接访问闭包 view，用已知 fit 近似：
    // fit 时 scale = min(vw/imgW, vh/imgH)*0.95，居中）
    const vw = cv.clientWidth, vh = cv.clientHeight;
    const scale = Math.min(vw / imgW, vh / imgH) * 0.95;
    const tx = (vw - imgW * scale) / 2, ty = (vh - imgH * scale) / 2;
    const sample = (ix, iy) => {
      const px = Math.round(tx + ix * scale), py = Math.round(ty + iy * scale);
      const d = ctx.getImageData(px, py, 1, 1).data;
      return [d[0] / 255, d[1] / 255, d[2] / 255];
    };
    return {
      imgW, imgH, vw, vh,
      border: sample(360, 20),
      sky: sample(360, 60),
      sky2: sample(360, 100),
      center: sample(360, 240),
      ground: sample(250, 350),
      rampDark: sample(348, 350),
      rampBright: sample(372, 350),
    };
  })()`);
  console.log('采样:', JSON.stringify(samples, null, 1));

  const luma = (p) => 0.2126 * p[0] + 0.7152 * p[1] + 0.0722 * p[2];
  const spread = (p) => Math.max(...p) - Math.min(...p);
  let failed = 0;
  const ok = (c2, m) => { console.log((c2 ? '  ✓ ' : '  ✗ ') + m); if (!c2) failed++; };

  ok(luma(samples.border) < 0.1, `边框(未曝光)→黑 (${luma(samples.border).toFixed(3)})`);
  ok(luma(samples.sky) > 0.55, `天空明亮 (${luma(samples.sky).toFixed(3)})`);
  ok(samples.sky[2] > samples.sky[0], `天空偏蓝 (${samples.sky.map(v => v.toFixed(2))})`);
  ok(spread(samples.center) < 0.06, `中心灰块中性 (spread ${spread(samples.center).toFixed(3)})`);
  ok(luma(samples.rampDark) < luma(samples.rampBright), `灰阶单调 (${luma(samples.rampDark).toFixed(2)}<${luma(samples.rampBright).toFixed(2)})`);
  ok(samples.ground[0] > samples.ground[2], `地面偏暖 (${samples.ground.map(v => v.toFixed(2))})`);
  ok(!st.err, `无 JS 错误 (${st.err || '无'})`);

  console.log(failed === 0 ? '\n浏览器端到端测试全部通过 ✔' : `\n${failed} 项失败 ✘`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => { console.error('测试失败:', e); process.exit(1); });
