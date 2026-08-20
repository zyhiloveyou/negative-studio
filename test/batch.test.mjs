/* ============================================================================
 * 批量处理浏览器测试：多图导入 / 列表 / 切换 / 独立参数 / 应用到全部 / 删除 / 批量导出
 * 前置：headless Chrome --remote-debugging-port=9222
 * ========================================================================== */
const CDP_PORT = 9222;
const FILES = [
  '/Users/zyh/Documents/harness/negative-studio/demo/negative-demo.png',
  '/Users/zyh/Documents/harness/negative-studio/tif 示例/IMG3486.tif',
  '/Users/zyh/Downloads/tiftest/IMG3108.tif',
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
  async click(sel) { await this.eval(`document.querySelector('${sel}').click()`); await sleep(120); }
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

  await c.send('Page.navigate', { url: 'http://127.0.0.1:8765/' });
  await sleep(2000);

  // 注入 3 个文件（多选）
  const doc = await c.send('DOM.getDocument');
  const node = await c.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#file-input' });
  await c.send('DOM.setFileInputFiles', { nodeId: node.nodeId, files: FILES });
  await sleep(25000); // 3 张解码 + 自动分析

  console.log('[1] 多图导入');
  let st = await c.eval('window.__nsState()');
  ok(st.loaded && st.count === 3, `导入 3 张 (count=${st.count})`);
  ok(!st.err, `无 JS 错误 (${st.err || '无'})`);
  const secVisible = await c.eval(`document.getElementById('batch-sec').style.display !== 'none'`);
  ok(secVisible, '批量列表已显示');
  const itemCount = await c.eval(`document.querySelectorAll('#file-list .file-item').length`);
  ok(itemCount === 3, `列表 3 项 (${itemCount})`);
  ok(st.currentIndex === 2, `当前项 = 最后导入 (index ${st.currentIndex})`);
  const names = await c.eval(`Array.from(document.querySelectorAll('#file-list .fi-name')).map(e => e.textContent)`);
  console.log('  列表:', names.join(' | '));

  console.log('\n[2] 列表切换');
  await c.eval(`document.querySelectorAll('#file-list .file-item')[0].click()`);
  await sleep(4000); // 切换需重新解码
  st = await c.eval('window.__nsState()');
  ok(st.currentIndex === 0, `切换到第 1 项 (index ${st.currentIndex})`);
  ok(st.imgW === 720 && st.imgH === 480, `demo 图尺寸 (${st.imgW}×${st.imgH})`);
  const activeCount = await c.eval(`document.querySelectorAll('#file-list .file-item.active').length`);
  ok(activeCount === 1, '列表高亮唯一');

  console.log('\n[3] 独立参数');
  const dmin1 = st.params.Dmin.map(v => v.toFixed(3)).join('/');
  await c.eval(`document.querySelectorAll('#file-list .file-item')[2].click()`);
  await sleep(4000);
  st = await c.eval('window.__nsState()');
  const dmin2 = st.params.Dmin.map(v => v.toFixed(3)).join('/');
  ok(st.currentIndex === 2, `切回第 3 项 (index ${st.currentIndex})`);
  ok(dmin1 !== dmin2, `各图参数独立 (demo Dmin=${dmin1} vs 柯达 Dmin=${dmin2})`);

  console.log('\n[4] 参数应用到全部');
  await c.click('#btn-apply-all');
  const batchStatus = await c.eval(`document.getElementById('batch-status').textContent`);
  ok(batchStatus.includes('应用到全部 3'), `应用提示 (${batchStatus})`);
  // 验证：切到第 1 项参数应等于第 3 项的柯达参数
  await c.eval(`document.querySelectorAll('#file-list .file-item')[0].click()`);
  await sleep(4000);
  st = await c.eval('window.__nsState()');
  const dminAfter = st.params.Dmin.map(v => v.toFixed(3)).join('/');
  ok(dminAfter === dmin2, `应用后第 1 项参数 = 柯达参数 (${dminAfter} vs ${dmin2})`);

  console.log('\n[5] 删除');
  await c.eval(`document.querySelectorAll('#file-list .file-item')[0].querySelector('.fi-del').click()`);
  await sleep(1500);
  st = await c.eval('window.__nsState()');
  ok(st.count === 2, `删除后剩 2 张 (${st.count})`);
  const secStillVisible = await c.eval(`document.getElementById('batch-sec').style.display !== 'none'`);
  ok(secStillVisible, '多图列表仍显示');

  console.log('\n[6] 批量导出 PNG');
  await c.click('#btn-export-all-png');
  await sleep(20000); // 2 张全分辨率处理 + 下载
  st = await c.eval('window.__nsState()');
  ok(!st.err, `批量导出无错误 (${st.err || '无'})`);
  const exportStatus = await c.eval(`document.getElementById('batch-status').textContent`);
  ok(exportStatus.includes('完成'), `导出完成提示 (${exportStatus})`);
  ok(st.count === 2 && st.loaded, '导出后状态正常');

  // 删除到只剩 1 张 → 列表隐藏
  await c.eval(`document.querySelectorAll('#file-list .file-item')[0].querySelector('.fi-del').click()`);
  await sleep(1500);
  const secHidden = await c.eval(`document.getElementById('batch-sec').style.display === 'none'`);
  ok(secHidden, '仅剩 1 张时列表隐藏');
  st = await c.eval('window.__nsState()');
  ok(st.loaded && st.count === 1, `单图模式正常 (count=${st.count})`);

  console.log(failed === 0 ? '\n批量处理测试全部通过 ✔' : `\n${failed} 项失败 ✘`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => { console.error('测试失败:', e); process.exit(1); });
