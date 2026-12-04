const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
process.env.AI_OS_TEST_URL = 'http://127.0.0.1:33200';
process.env.QA_RUNTIME_ROOT ||= path.resolve(__dirname, '../../AI-OS-Preview-Staging/video-hover-icon-centered-20261023-stage-r1/resources/app');
const { openFixture, writeJSON, quantiles } = require('./dom-scaling-test-support.cjs');

async function main() {
  const evidenceRoot = path.resolve(__dirname, '../.design/qwen-outpaint-20261203');
  const evidence = process.env.BENDO_OUTPAINT_TEST_OUTPUT ? path.resolve(process.env.BENDO_OUTPAINT_TEST_OUTPUT) : evidenceRoot;
  const example = path.join(evidenceRoot, 'user-example-source.png');
  fs.mkdirSync(evidence, { recursive: true });
  let captured;
  let backendReady = false;
  const fixture = await openFixture({ width: 1440, height: 960, preparePage: async page => {
    await page.route('**/output/qa-outpaint-source.png*', route => route.fulfill(fs.existsSync(example) ? {
      contentType: 'image/png', path: example, headers: { 'access-control-allow-origin': '*' },
    } : {
      contentType: 'image/svg+xml',
      headers: { 'access-control-allow-origin': '*' },
      body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 2048 2048" width="2048" height="2048"><rect width="2048" height="2048" fill="#925044"/><circle cx="1050" cy="685" r="415" fill="#dcbe72"/><path d="M0 1700L450 1120l210 260 390-340 260 210 738 80v718H0Z" fill="#254b43"/><path d="M365 1490h220v360H365z" fill="#d1a589"/></svg>',
    }));
    await page.route('**/output/qa-outpaint-result.png*', route => route.fulfill({
      contentType: 'image/png', body: captured.png,
    }));
    await page.route('**/api/outpaint', async route => {
      if (route.request().method() === 'GET') return route.fulfill({
        status: backendReady ? 200 : 404,
        json: backendReady ? { workflow_version: 'qwen2.1-turbo-outpaint-v1' } : {},
      });
      const { image, ...post } = route.request().postDataJSON();
      assert.equal(typeof image === 'string' && image.startsWith('data:image/png;base64,'), true);
      captured = { post, png: Buffer.from(image.slice('data:image/png;base64,'.length), 'base64') };
      await route.fulfill({ status: 202, json: { task_id: 'qa-outpaint-1' } });
    });
    await page.route('**/api/upscale/status?**', route => route.fulfill({
      json: { status: 'success', progress: 100, images: ['/output/qa-outpaint-result.png'] },
    }));
  } });

  try {
    const { page } = fixture;
    const nodeId = await page.evaluate(async () => {
      await AiOsModuleLoader.ensure(['canvas-node-media', 'canvas-node-generator']);
      const node = addCanvasImage('/output/qa-outpaint-source.png', '扩图构图验收图', { x: 40, y: 40 }, { assetId: 'qa-outpaint-asset' });
      selectCanvasNode(node);
      return node.dataset.id;
    });
    await page.waitForFunction(id => getCanvasNode(id)?.querySelector('img')?.naturalWidth === 2048, nodeId);
    const opened = await page.evaluate(async id => {
      const node = getCanvasNode(id);
      const result = await openCanvasInlineOutpaint(node);
      return { result, status: node?.textContent.slice(0, 120) };
    }, nodeId);
    assert.equal(opened.result, true, JSON.stringify(opened));

    const editor = page.locator('#canvasInlineOutpaint');
    await editor.waitFor({ state: 'visible' });
    const readGeometry = () => page.evaluate(() => ({
      geometry: window.CanvasOutpaintGeometry.snapshot(canvasInlineOutpaintState.geometry),
      sourcePoint: [Number(canvasInlineOutpaintState.node.dataset.x), Number(canvasInlineOutpaintState.node.dataset.y)],
      badges: [...document.querySelectorAll('#canvasInlineOutpaint [data-inline-outpaint-ratio]')]
        .filter(button => button.classList.contains('is-active')).map(button => button.dataset.inlineOutpaintRatio),
      disabled: document.querySelector('#canvasInlineOutpaint [data-inline-outpaint-submit]').disabled,
      frame: document.querySelector('[data-inline-outpaint-frame]').getBoundingClientRect().toJSON(),
      image: document.querySelector('[data-inline-outpaint-image]').getBoundingClientRect().toJSON(),
      photo: document.querySelector('[data-inline-outpaint-image] img').getBoundingClientRect().toJSON(),
      bar: document.querySelector('.canvas-inline-outpaint-bar').getBoundingClientRect().toJSON(),
    }));
    const assertOpen = async label => {
      const open = await page.evaluate(() => ({
        open: Boolean(canvasInlineOutpaintState),
        selected: [...canvasState.selectedIds],
      }));
      assert.equal(open.open, true, `${label} 工具状态仍打开 ${JSON.stringify(open)}`);
    };
    const initial = await readGeometry();
    assert.deepEqual([initial.geometry.outputWidth, initial.geometry.outputHeight,
      initial.geometry.rotation, initial.geometry.padding], [2048, 2048, 0,
      { left: 0, top: 0, right: 0, bottom: 0 }]);
    assert.deepEqual(initial.badges, []);
    assert.equal(initial.disabled, true);
    assert.ok(Math.abs(initial.image.width - initial.photo.width) < 1 && Math.abs(initial.image.height - initial.photo.height) < 1,
      `预览实际图片应完整铺满等比区域：${JSON.stringify({ wrapper: initial.image, photo: initial.photo })}`);
    assert.ok(initial.bar.left >= 0 && initial.bar.right <= 1440, JSON.stringify(await editor.evaluate(editor => {
      const bar = editor.querySelector('.canvas-inline-outpaint-bar');
      const stage = editor.querySelector('[data-inline-outpaint-stage]');
      const input = bar.querySelector('input');
      return { bar: bar.getBoundingClientRect(), attributes: bar.style.cssText, stage: stage.getBoundingClientRect(),
        viewport: document.getElementById('infiniteCanvas').getBoundingClientRect(), input: getComputedStyle(input).width };
    })));
    await page.screenshot({ path: path.join(evidence, 'qwen-outpaint-default.png') });

    await editor.locator('[data-inline-outpaint-ratio="16:9"]').click();
    const locked = await readGeometry();
    assert.deepEqual([locked.geometry.outputWidth, locked.geometry.outputHeight], [3641, 2048]);
    assert.deepEqual(locked.badges, ['16:9']);
    await page.screenshot({ path: path.join(evidence, 'qwen-outpaint-center-16x9.png') });

    const drag = async (selector, dx, dy) => {
      const box = await editor.locator(selector).boundingBox();
      assert.ok(box, `${selector} 可见`);
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      await assertOpen(`${selector} 按下`);
      await page.mouse.move(box.x + box.width / 2 + dx, box.y + box.height / 2 + dy, { steps: 4 });
      await assertOpen(`${selector} 移动`);
      await page.mouse.up();
      await assertOpen(`${selector} 松开`);
    };
    for (const side of ['top-left', 'top', 'top-right', 'right', 'bottom-right', 'bottom', 'bottom-left', 'left']) {
      const before = await readGeometry();
      await drag(`[data-inline-outpaint-side="${side}"]`,
        side.includes('left') ? -12 : side.includes('right') ? 12 : 0,
        side.includes('top') ? -10 : side.includes('bottom') ? 10 : 0);
      const after = await readGeometry();
      assert.equal(after.geometry.ratio, '16:9');
      assert.equal(after.badges[0], '16:9');
      assert.ok(Object.values(after.geometry.padding).every(value => value >= 0));
      assert.ok(after.geometry.outputWidth !== before.geometry.outputWidth
        || after.geometry.outputHeight !== before.geometry.outputHeight, `${side} 修改外框`);
      assert.ok(after.geometry.outputWidth <= 5120 && after.geometry.outputHeight <= 5120);
    }
    writeJSON(path.join(evidence, 'locked-geometry.json'), await readGeometry());

    const imageBeforeMove = await readGeometry();
    await drag('[data-inline-outpaint-image]', 36, 20);
    const moved = await readGeometry();
    assert.ok(moved.geometry.imageX !== imageBeforeMove.geometry.imageX || moved.geometry.imageY !== imageBeforeMove.geometry.imageY);
    assert.deepEqual(moved.frame, imageBeforeMove.frame, '拖动原图时外框屏幕坐标保持不变');
    assert.ok(moved.image.x > imageBeforeMove.image.x + 28, '原图实际在屏幕上向右移动');
    assert.deepEqual(moved.sourcePoint, initial.sourcePoint, '拖图不移动画布节点');
    assert.equal(moved.geometry.ratio, '16:9');
    await page.screenshot({ path: path.join(evidence, 'qwen-outpaint-right.png') });
    await drag('[data-inline-outpaint-image]', -110, -16);
    const movedLeft = await readGeometry();
    assert.ok(movedLeft.image.x < moved.image.x - 70);
    assert.deepEqual(movedLeft.frame, moved.frame);
    await page.screenshot({ path: path.join(evidence, 'qwen-outpaint-left.png') });

    const rotation = await editor.locator('[data-inline-outpaint-rotate]').boundingBox();
    const imageRect = await editor.locator('[data-inline-outpaint-image]').boundingBox();
    const center = { x: imageRect.x + imageRect.width / 2, y: imageRect.y + imageRect.height / 2 };
    const handleX = rotation.x + rotation.width / 2;
    const handleY = rotation.y + rotation.height / 2;
    const angle = Math.atan2(handleY - center.y, handleX - center.x) + Math.PI / 6;
    const radius = Math.hypot(handleX - center.x, handleY - center.y);
    await page.mouse.move(handleX, handleY);
    await page.keyboard.down('Shift');
    await page.mouse.down();
    await page.mouse.move(center.x + Math.cos(angle) * radius, center.y + Math.sin(angle) * radius, { steps: 5 });
    await page.mouse.up();
    await page.keyboard.up('Shift');
    const rotated = await readGeometry();
    assert.equal(rotated.geometry.rotation, 30, '连续旋转支持非直角，Shift 按 15° 吸附');
    assert.equal(rotated.geometry.ratio, '16:9');
    writeJSON(path.join(evidence, 'rotated-geometry.json'), rotated);
    await page.screenshot({ path: path.join(evidence, 'qwen-outpaint-rotated.png') });

    const raster = await page.evaluate(async () => {
      const state = canvasInlineOutpaintState;
      const source = resolveCanvasImageToolSource(state.node);
      const geometry = window.CanvasOutpaintGeometry.snapshot(state.geometry);
      const result = await createOutpaintAlphaInput(source.url, geometry);
      const image = new Image();
      image.src = result.dataUrl;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const context = canvas.getContext('2d');
      context.drawImage(image, 0, 0);
      const corner = context.getImageData(0, 0, 1, 1).data;
      const centerPixel = context.getImageData(
        Math.floor(geometry.imageX + geometry.sourceWidth / 2),
        Math.floor(geometry.imageY + geometry.sourceHeight / 2), 1, 1,
      ).data;
      return {
        width: image.naturalWidth, height: image.naturalHeight,
        cornerAlpha: corner[3], centerAlpha: centerPixel[3], geometry, dataUrlLength: result.dataUrl.length,
      };
    });
    assert.deepEqual([raster.width, raster.height], [rotated.geometry.outputWidth, rotated.geometry.outputHeight]);
    assert.equal(raster.cornerAlpha, 0, '外扩区域透明，由 ComfyUI LoadImage 的 MASK 输出识别');
    assert.ok(raster.centerAlpha > 0, '原图区域保留可见像素');
    await editor.locator('[data-inline-outpaint-prompt]').fill('延续原图色调');
    await editor.locator('[data-inline-outpaint-submit]').click();
    await editor.getByText('当前开发宿主尚未加载').waitFor();
    assert.equal(captured, undefined, '旧宿主不会收到扩图 POST');
    assert.deepEqual((await readGeometry()).geometry, rotated.geometry, '后端暂不可用时保留编辑状态');
    backendReady = true;
    await editor.locator('[data-inline-outpaint-submit]').click();
    await page.waitForFunction(() => [...document.querySelectorAll('[data-outpaint-geometry]')].length === 1);
    assert.ok(captured, '实际 UI 提交已由浏览器路由捕获');
    assert.equal(captured.post.alphaMaskInput, true);
    assert.equal(captured.post.prompt, '延续原图色调');
    assert.equal(captured.post.geometry.sourceNodeId, nodeId);
    assert.equal(captured.post.geometry.sourceAssetId, 'qa-outpaint-asset');
    assert.equal(captured.post.geometry.workflowVersion, 'qwen2.1-turbo-outpaint-v1');
    assert.deepEqual(captured.post.geometry.padding, rotated.geometry.padding);
    assert.equal(captured.post.geometry.imageX, rotated.geometry.imageX);
    assert.equal(captured.post.geometry.rotation, rotated.geometry.rotation);
    assert.deepEqual([captured.png.readUInt32BE(16), captured.png.readUInt32BE(20)],
      [rotated.geometry.outputWidth, rotated.geometry.outputHeight]);
    const resultSnapshot = await page.evaluate(() => serializeCanvasNode(document.querySelector('[data-outpaint-geometry]')).outpaintGeometry);
    assert.equal(resultSnapshot.rotation, rotated.geometry.rotation);
    assert.equal(resultSnapshot.actualWidth, rotated.geometry.outputWidth);
    fs.writeFileSync(path.join(evidence, 'request-alpha.png'), captured.png);
    writeJSON(path.join(evidence, 'request-snapshot.json'), {
      post: captured.post, pngSha256: crypto.createHash('sha256').update(captured.png).digest('hex'),
      alphaRaster: raster, postedToRealBackend: false,
    });

    const reopened = await page.evaluate(async id => {
      const node = getCanvasNode(id) || ensureCanvasNodeMounted(id);
      selectCanvasNode(node);
      return openCanvasInlineOutpaint(node);
    }, nodeId);
    assert.equal(reopened, true);
    await editor.locator('[data-inline-outpaint-ratio="9:16"]').click();
    const portrait = await readGeometry();
    assert.deepEqual([portrait.geometry.outputWidth, portrait.geometry.outputHeight], [2048, 3641]);
    await page.screenshot({ path: path.join(evidence, 'qwen-outpaint-portrait.png') });
    await editor.locator('[data-inline-outpaint-ratio="9:16"]').click();
    assert.deepEqual((await readGeometry()).geometry.padding, initial.geometry.padding);
    await editor.locator('[data-inline-outpaint-ratio="4:3"]').click();
    await editor.locator('[data-inline-outpaint-reset]').click();
    const reset = await readGeometry();
    assert.deepEqual([reset.geometry.outputWidth, reset.geometry.outputHeight, reset.geometry.rotation], [2048, 2048, 0]);
    assert.deepEqual(reset.badges, []);
    await page.screenshot({ path: path.join(evidence, 'qwen-outpaint-reset.png') });
    const freeStart = await readGeometry();
    await drag('[data-inline-outpaint-side="right"]', 30, 0);
    const freeEnd = await readGeometry();
    assert.equal(freeEnd.geometry.ratio, null);
    assert.notEqual(freeEnd.geometry.outputWidth, freeStart.geometry.outputWidth);
    await drag('[data-inline-outpaint-side="bottom"]', 0, 35);
    const freeBottom = await readGeometry();
    assert.equal(freeBottom.geometry.outputWidth, freeEnd.geometry.outputWidth);
    assert.ok(freeBottom.geometry.outputHeight > freeEnd.geometry.outputHeight);
    await page.screenshot({ path: path.join(evidence, 'qwen-outpaint-asymmetric-free.png') });
    await page.evaluate(scale => { canvasState.scale = scale; applyCanvasTransformNow(); }, 0.72);
    await editor.evaluate(() => layoutCanvasInlineOutpaint(canvasInlineOutpaintState.node));
    assert.deepEqual((await readGeometry()).geometry, freeBottom.geometry, '画布缩放不改变像素几何');
    await page.evaluate(() => {
      window.__outpaintFrameTimings = { frames: [], longTasks: [] };
      const timings = window.__outpaintFrameTimings;
      timings.longObserver = new PerformanceObserver(list => timings.longTasks.push(...list.getEntries().map(entry => entry.duration)));
      timings.longObserver.observe({ type: 'longtask' });
      let previous = performance.now();
      const sample = now => {
        timings.frames.push(now - previous);
        previous = now;
        timings.sample = requestAnimationFrame(sample);
      };
      timings.sample = requestAnimationFrame(sample);
    });
    const perfHandle = await editor.locator('[data-inline-outpaint-side="right"]').boundingBox();
    await page.mouse.move(perfHandle.x + perfHandle.width / 2, perfHandle.y + perfHandle.height / 2);
    await page.mouse.down();
    await page.mouse.move(perfHandle.x + perfHandle.width / 2 + 45, perfHandle.y + perfHandle.height / 2, { steps: 48 });
    await page.mouse.up();
    const perf = await page.evaluate(() => {
      const { frames, longTasks, longObserver, sample } = window.__outpaintFrameTimings;
      cancelAnimationFrame(sample);
      longObserver.disconnect();
      return { frames, longTasks };
    });
    writeJSON(path.join(evidence, 'frame-timing.json'), {
      browser: 'Edge headless', viewport: [1440, 960], canvasScale: .72,
      intervalMs: quantiles(perf.frames.slice(1)), longTasksMs: perf.longTasks,
    });
    await page.evaluate(() => closeCanvasInlineOutpaint());
    assert.equal(await editor.count(), 0);
    assert.deepEqual(fixture.errors, []);
    console.log('固定 33200 扩图交互、遮罩和执行请求验证通过。实际请求只到浏览器测试路由。');
  } finally {
    await fixture.close();
  }
}

async function checkViewports() {
  const evidence = path.resolve(__dirname, '../.design/qwen-outpaint-20261203');
  const original = path.join(evidence, 'user-example-source.png');
  const checks = [];
  for (const width of [390, 768, 1440, 1728]) {
    const fixture = await openFixture({ width, height: 900, preparePage: page => page.route(
      '**/output/qa-outpaint-display.png*', route => route.fulfill(fs.existsSync(original)
        ? { contentType: 'image/png', path: original }
        : { contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="2048" height="2048"><path fill="green" d="M0 0H2048V2048H0Z"/></svg>' }),
    ) });
    try {
      const page = fixture.page;
      await page.evaluate(async () => {
        const node = addCanvasImage('/output/qa-outpaint-display.png', '扩图验收', { x: 40, y: 45 });
        selectCanvasNode(node);
        canvasState.scale = innerWidth < 800 ? .6 : .9;
        applyCanvasTransformNow();
        await openCanvasInlineOutpaint(node);
      });
      const editor = page.locator('#canvasInlineOutpaint');
      await editor.locator('[data-inline-outpaint-ratio="16:9"]').click();
      const input = editor.locator('[data-inline-outpaint-prompt]');
      await input.focus();
      await input.fill('补充提示词');
      const bar = await editor.locator('.canvas-inline-outpaint-bar').boundingBox();
      const frame = await editor.locator('[data-inline-outpaint-frame]').boundingBox();
      const viewport = await page.locator('#infiniteCanvas').boundingBox();
      assert.ok(bar.x >= viewport.x - 1 && bar.x + bar.width <= viewport.x + viewport.width + 1,
        `${width}px 工具栏在画布横向视口内 ${JSON.stringify(bar)}`);
      assert.ok(bar.y >= frame.y + frame.height - 1 && bar.y + bar.height <= viewport.y + viewport.height + 1,
        `${width}px 工具栏能完整操作且不遮住画面 ${JSON.stringify({bar, frame, viewport})}`);
      assert.ok(frame.x >= viewport.x + 8 && frame.x + frame.width <= viewport.x + viewport.width - 8,
        `${width}px 外框八个手柄都能操作 ${JSON.stringify({frame, viewport})}`);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width, '页面没有横向溢出');
      const selected = editor.locator('[data-inline-outpaint-ratio="16:9"]');
      if (width !== 390) await selected.hover();
      assert.equal(await selected.getAttribute('aria-pressed'), 'true');
      assert.deepEqual(fixture.errors, []);
      await page.screenshot({ path: path.join(evidence, `qwen-outpaint-viewport-${width}.png`) });
      checks.push({ width, bar, frame, pageErrors: fixture.errors });
    } finally {
      await fixture.close();
    }
  }
  writeJSON(path.join(evidence, 'viewport-checks.json'), checks);
  console.log('扩图工具在 390、768、1440、1728 宽度通过定位、焦点与横向溢出定向检查。');
}

(process.argv.includes('--viewports') ? checkViewports() : main()).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
