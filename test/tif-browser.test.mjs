/* ============================================================================
 * 浏览器端到端测试：真实尼康扫描仪 TIF（蓝凤凰 + 柯达 400）
 * 通过 CDP DOM.setFileInputFiles 给 file input 注入真实文件，
 * 验证：TIFF 解码 → 输入Gamma自动估计 → 去色罩渲染 → 无 JS 错误
 * 前置：headless Chrome --remote-debugging-port=9222
 * ========================================================================== */
const CDP_PORT = 9222;
const FILES = [
  { path: '/Users/zyh/Documents/harness/negative-studio/tif 示例/IMG3486.tif', label: '蓝凤凰', w: 4482, h: 3348, g: 2.2, border: ['b', 8] },
  { path: '/Users/zyh/Downloads/tiftest/IMG3108.tif', label: '柯达400', w: 2952, h: 2000, g: 2.2, border: ['r', 8] },
];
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

async function main() {
  const targets = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
  const page = targets.find((t) => t.type === 'page');
  const c = await CDP.connect(page.webSocketDebuggerUrl);
  await c.send('Page.enable');
  await c.send('Runtime.enable');
  await c.send('DOM.enable');

  let failed = 0;
  const ok = (cond, msg) => { console.log((cond ? '  ✓ ' : '  ✗ ') + msg); if (!cond) failed++; };

  for (const file of FILES) {
    console.log(`\n--- ${file.label} (${file.path}) ---`);
    await c.send('Page.navigate', { url: 'http://127.0.0.1:8765/' });
    await sleep(2000);

    // 通过 DOM.setFileInputFiles 注入真实 TIF
    const doc = await c.send('DOM.getDocument');
    const node = await c.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#file-input' });
    await c.send('DOM.setFileInputFiles', { nodeId: node.nodeId, files: [file.path] });

    // 等解码 + 自动分析 + 渲染
    await sleep(file.w * file.h > 10e6 ? 12000 : 8000);

    const st = await c.eval('window.__nsState()');
    ok(st.loaded, 'TIFF 加载成功');
    ok(!st.err, `无 JS 错误 (${st.err || '无'})`);
    ok(st.imgW === file.w && st.imgH === file.h, `尺寸 ${file.w}×${file.h} (${st.imgW}×${st.imgH})`);
    ok(Math.abs(st.params.inGamma - file.g) < 0.5, `输入Gamma 自动估计 ≈${file.g} (${st.params.inGamma})`);
    ok(st.params.printMode === 'linear', '默认线性恢复模式');
    ok(st.params.Dref > 0.4 && st.params.Dref < 2, `Dref 合理 (${st.params.Dref.toFixed(2)})`);

    // 从 viewer canvas 采样验证渲染结果
    const samples = await c.eval(`(() => {
      const cv = document.getElementById('viewer');
      const ctx = cv.getContext('2d');
      const s = window.__nsState();
      const rect = cv.getBoundingClientRect();
      const scale = Math.min(rect.width / s.imgW, rect.height / s.imgH) * 0.95;
      const tx = (rect.width - s.imgW * scale) / 2, ty = (rect.height - s.imgH * scale) / 2;
      const sample = (ix, iy) => {
        const px = Math.round(tx + ix * scale), py = Math.round(ty + iy * scale);
        const d = ctx.getImageData(px, py, 1, 1).data;
        return [d[0] / 255, d[1] / 255, d[2] / 255];
      };
      return {
        // 干净基色边框采样（被片夹遮挡的边框反转后会发白，属物理预期）
        border: ${file.border[0] === 'b'
          ? `sample(${Math.round(file.w / 2)}, ${file.h - file.border[1]})`
          : `sample(${file.w - file.border[1]}, ${Math.round(file.h / 2)})`},
        center: sample(${Math.round(file.w / 2)}, ${Math.round(file.h / 2)}),
        quarter: sample(${Math.round(file.w / 2)}, ${Math.round(file.h / 4)}),
      };
    })()`);
    const luma = (p) => 0.2126 * p[0] + 0.7152 * p[1] + 0.0722 * p[2];
    console.log('  采样:', JSON.stringify(samples).replace(/,/g, ', '));
    ok(luma(samples.border) < 0.2, `下边框反转后黑/暗 (${luma(samples.border).toFixed(3)})`);
    ok(luma(samples.center) > 0.1, `中心有内容 (${luma(samples.center).toFixed(3)})`);
    ok(luma(samples.quarter) > 0, '上1/4 有内容');
  }

  console.log(failed === 0 ? '\n尼康 TIF 浏览器测试全部通过 ✔' : `\n${failed} 项失败 ✘`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => { console.error('测试失败:', e); process.exit(1); });
