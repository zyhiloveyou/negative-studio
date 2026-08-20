/* ============================================================================
 * 浏览器交互测试：吸管 / 滑块 / 空格对比 / 旋转 / 导出
 * 前置：Chrome --remote-debugging-port=9222 已运行，先跑 browser.test.mjs 的场景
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
    if (r.exceptionDetails) throw new Error('eval exception: ' + (r.exceptionDetails.exception && r.exceptionDetails.exception.description));
    return r.result.value;
  }
  async click(selector) { await this.eval(`document.querySelector('${selector}').click()`); await sleep(120); }
  async mouseClickAt(x, y) {
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    await sleep(150);
  }
  async keyDown(code) {
    await this.send('Input.dispatchKeyEvent', { type: 'keyDown', code, key: ' ' });
    await sleep(150);
  }
  async keyUp(code) {
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', code, key: ' ' });
    await sleep(150);
  }
}

async function main() {
  const targets = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
  const page = targets.find((t) => t.type === 'page');
  const c = await CDP.connect(page.webSocketDebuggerUrl);
  await c.send('Page.enable');
  await c.send('Runtime.enable');
  await c.send('Page.navigate', { url: 'http://127.0.0.1:8765/?demo=1' });
  await sleep(4000);

  let failed = 0;
  const ok = (cond, msg) => { console.log((cond ? '  ✓ ' : '  ✗ ') + msg); if (!cond) failed++; };

  const st0 = await c.eval('window.__nsState()');
  ok(st0.loaded && !st0.err, `页面就绪 (err=${st0.err || '无'})`);

  // 1) 吸管：灰点 → 点击图像中心
  await c.click('#pick-grey');
  const rect = await c.eval(`(() => { const r = document.getElementById('viewer').getBoundingClientRect(); return { left: r.left, top: r.top, w: r.width, h: r.height }; })()`);
  const imgW = st0.imgW, imgH = st0.imgH;
  const scale = Math.min(rect.w / imgW, rect.h / imgH) * 0.95;
  const cx = rect.left + (rect.w - imgW * scale) / 2 + 360 * scale;
  const cy = rect.top + (rect.h - imgH * scale) / 2 + 240 * scale;
  await c.mouseClickAt(cx, cy);
  const st1 = await c.eval('window.__nsState()');
  const wb1 = st1.params.wb;
  const pickText = await c.eval(`document.getElementById('pick-status').textContent`);
  ok(pickText.includes('灰点已设'), `灰点吸管生效 (${pickText})`);
  ok(wb1.some((v) => Math.abs(v - 1) > 0.01), `wb 已调整 (${wb1.map((v) => v.toFixed(2))})`);

  // 2) 滑块：曝光 +1 EV → 画面变亮
  await c.eval(`(() => {
    const i = document.querySelector('.ctl[data-param="exposure"] input');
    i.value = 1; i.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await sleep(300);
  const lum = await c.eval(`(() => {
    const cv = document.getElementById('viewer');
    const ctx = cv.getContext('2d');
    const st = window.__nsState();
    const rect = cv.getBoundingClientRect();
    const scale = Math.min(rect.width / st.imgW, rect.height / st.imgH) * 0.95;
    const x = Math.round((rect.width - st.imgW * scale) / 2 + 360 * scale);
    const y = Math.round((rect.height - st.imgH * scale) / 2 + 240 * scale);
    const d = ctx.getImageData(x, y, 1, 1).data;
    return (0.2126 * d[0] + 0.7152 * d[1] + 0.0722 * d[2]) / 255;
  })()`);
  ok(lum > 0.8, `曝光 +1EV 后中心变亮 (${lum.toFixed(2)})`);
  await c.eval(`(() => {
    const i = document.querySelector('.ctl[data-param="exposure"] input');
    i.value = 0; i.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await sleep(300);

  // 3) 空格 = 原图对比（边框应显示橙色基色，不是黑）
  await c.keyDown('Space');
  const borderRaw = await c.eval(`(() => {
    const cv = document.getElementById('viewer');
    const ctx = cv.getContext('2d');
    const st = window.__nsState();
    const rect = cv.getBoundingClientRect();
    const scale = Math.min(rect.width / st.imgW, rect.height / st.imgH) * 0.95;
    const x = Math.round((rect.width - st.imgW * scale) / 2 + 360 * scale);
    const y = Math.round((rect.height - st.imgH * scale) / 2 + 20 * scale);
    const d = ctx.getImageData(x, y, 1, 1).data;
    return [d[0] / 255, d[1] / 255, d[2] / 255];
  })()`);
  const labelVisible = await c.eval(`!document.getElementById('before-label').classList.contains('hidden')`);
  ok(labelVisible, '空格按住显示"原始负片"标签');
  ok(borderRaw[0] > 0.5 && borderRaw[0] > borderRaw[2], `原图边框显示橙色基色 (${borderRaw.map((v) => v.toFixed(2))})`);
  await c.keyUp('Space');

  // 4) 旋转 90° → 宽高互换
  await c.click('#rot-cw');
  const st2 = await c.eval('window.__nsState()');
  ok(st2.imgW === imgH && st2.imgH === imgW, `右转90° 后尺寸互换 (${st2.imgW}×${st2.imgH})`);
  await c.click('#rot-ccw');

  // 5) 导出 PNG（不报错即可）
  await c.eval(`document.getElementById('btn-export-png').click()`);
  await sleep(1500);
  const st3 = await c.eval('window.__nsState()');
  ok(!st3.err, `导出后无 JS 错误 (${st3.err || '无'})`);

  console.log(failed === 0 ? '\n交互测试全部通过 ✔' : `\n${failed} 项失败 ✘`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => { console.error('测试失败:', e); process.exit(1); });
