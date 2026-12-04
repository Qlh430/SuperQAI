const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
process.env.AI_OS_TEST_URL = 'http://127.0.0.1:33200';
process.env.QA_RUNTIME_ROOT ||= path.resolve(__dirname, '../../AI-OS-Preview-Staging/video-hover-icon-centered-20261023-stage-r1/resources/app');
const { openFixture, writeJSON } = require('./dom-scaling-test-support.cjs');
const artifacts = path.resolve(__dirname, '../.design/image-import-preview-20261203');
const image = '<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="800"><rect width="1600" height="800" fill="#458872"/></svg>';
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const reports = {
  output: /^http:\/\/127\.0\.0\.1:33200\/output\/qa-import-/,
  web: /^https:\/\/qa-bendo-images\.invalid\//,
};

async function checkOtherImports(fixture) {
  const { page } = fixture;
  const uploads = new Map();
  const bodies = new Map();
  const outputRequests = [];
  const downloaded = [];
  let activeUploads = 0;
  let peakUploads = 0;
  await page.route(reports.web, route => {
    downloaded.push(route.request().url());
    return route.fulfill({ contentType: 'image/svg+xml', headers: { 'access-control-allow-origin': '*' }, body: image });
  });
  await page.route(reports.output, async route => {
    const name = new URL(route.request().url()).pathname.split('/').at(-1);
    outputRequests.push(name);
    await pause(120);
    const body = bodies.get(name);
    await route.fulfill({ contentType: body?.type || 'image/svg+xml', body: body?.bytes || image });
  });
  await page.route('**/api/image-thumbnails?*', route => {
    const source = new URL(route.request().url()).searchParams.get('source');
    return route.fulfill({ json: { item: { thumbnailUrl: `${source}-thumb.svg`, width: 1600, height: 800 } } });
  });
  await page.route('**/api/upload-image', async route => {
    const headers = route.request().headers();
    const name = decodeURIComponent(headers['x-file-name']);
    uploads.set(name, (uploads.get(name) || 0) + 1);
    activeUploads++;
    peakUploads = Math.max(peakUploads, activeUploads);
    try {
      await pause(300);
      if (name === 'retry.svg' && uploads.get(name) === 1) {
        return await route.fulfill({ status: 503, json: { error: '验收模拟上传失败' } });
      }
      bodies.set(`qa-import-${name}`, { type: headers['content-type'], bytes: route.request().postDataBuffer() });
      return await route.fulfill({ json: { url: `/output/qa-import-${name}`, asset: { id: `persisted-${name}` } } });
    } finally {
      activeUploads--;
    }
  });

  await page.evaluate(() => {
    window.qaImportSamples = { gaps: [], longTasks: [], brokenFrames: 0, emptyFramesAfterPreview: 0, running: true };
    const samples = window.qaImportSamples;
    const seen = new Set();
    new PerformanceObserver(list => samples.longTasks.push(...list.getEntries().map(task => task.duration))).observe({ type: 'longtask' });
    let previous = performance.now();
    const record = now => {
      samples.gaps.push(now - previous);
      previous = now;
      for (const node of document.querySelectorAll('.canvas-node-asset-collection')) {
        const rect = node.getBoundingClientRect();
        if (rect.right < 0 || rect.bottom < 0 || rect.left > innerWidth || rect.top > innerHeight) continue;
        const images = [...node.querySelectorAll('img')].filter(img => !img.hidden && getComputedStyle(img).visibility === 'visible');
        if (images.some(img => img.src && img.complete && !img.naturalWidth)) samples.brokenFrames++;
        if (images.some(img => img.naturalWidth)) seen.add(node.dataset.id);
        else if (seen.has(node.dataset.id)) samples.emptyFramesAfterPreview++;
      }
      if (samples.running) requestAnimationFrame(record);
    };
    requestAnimationFrame(record);
  });
  const deliver = (event, items, offset = 0) => page.evaluate(async ({ event, items, offset, image }) => {
    const transfer = new DataTransfer();
    for (const item of items) {
      if (item.type === 'png') {
        const raster = document.createElement('canvas');
        raster.width = 4096;
        raster.height = 2048;
        const context = raster.getContext('2d');
        context.fillStyle = '#458872';
        context.fillRect(0, 0, raster.width, raster.height);
        const blob = await new Promise(resolve => raster.toBlob(resolve, 'image/png'));
        transfer.items.add(new File([blob], item.name, { type: 'image/png' }));
      } else if (item.name) {
        transfer.items.add(new File([image], item.name, { type: 'image/svg+xml' }));
      } else transfer.setData(item.mime, item.value);
    }
    const canvas = document.querySelector('#infiniteCanvas');
    document.activeElement?.blur();
    canvas.dispatchEvent(event === 'paste'
      ? new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: transfer })
      : new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer, clientX: 200 + offset, clientY: 230 + offset }));
  }, { event, items, offset, image });
  const waitForAssets = names => page.waitForFunction(expected => {
    const canvas = serializeCanvasBoard();
    const saved = JSON.stringify(canvas);
    return expected.every(name => saved.includes(`persisted-${name}`));
  }, names, { timeout: 11000 });

  await deliver('drop', [{ name: 'large.png', type: 'png' }, { name: 'batch.svg' }, { name: 'retry.svg' }], -65);
  await page.mouse.move(1050, 220);
  await page.mouse.down({ button: 'middle' });
  await page.mouse.move(933, 197, { steps: 12 });
  await page.mouse.up({ button: 'middle' });
  await page.mouse.wheel(0, 125);
  const retry = page.locator('.canvas-image-import-status button').last();
  await retry.waitFor({ state: 'visible', timeout: 10000 });
  assert.equal(await retry.evaluate(button => button.closest('.canvas-node').querySelector('.canvas-image-import-preview img')?.naturalWidth > 0), true);
  await retry.evaluate(button => {
    const rect = button.getBoundingClientRect();
    canvasState.x += innerWidth / 2 - rect.x;
    canvasState.y += innerHeight / 2 - rect.y;
    applyCanvasTransformNow();
  });
  await retry.click({ timeout: 4500 });
  await waitForAssets(['large.png', 'batch.svg', 'retry.svg']);
  assert.equal(uploads.get('retry.svg'), 2);
  assert.equal(peakUploads, 2);
  await deliver('paste', [{ name: 'clipboard.svg' }]);
  await waitForAssets(['clipboard.svg']);
  await deliver('paste', [{ mime: 'text/html', value: '<img src="https://qa-bendo-images.invalid/web-copy">' }]);
  await waitForAssets(['web-copy.svg']);
  await deliver('drop', [{ mime: 'text/uri-list', value: 'https://qa-bendo-images.invalid/web-drop.svg' }], 190);
  await waitForAssets(['web-drop.svg']);
  await deliver('paste', [{ mime: 'text/plain', value: 'https://qa-bendo-images.invalid/web-drop.svg' }]);
  await page.waitForFunction(() => serializeCanvasBoard().nodes.filter(node =>
    node.assetCollection?.members.some(member => member.assetId === 'persisted-web-drop.svg')).length === 2);
  assert.equal(downloaded.length, 2, '重新导入已保存的同一网页图片应复用资源');
  assert.equal(uploads.get('web-drop.svg'), 1);
  await page.locator('#canvasImageInput').setInputFiles({ name: 'file-picker.svg', mimeType: 'image/svg+xml', buffer: Buffer.from(image) });
  await waitForAssets(['file-picker.svg']);

  const assetId = await page.evaluate(() => {
    Object.assign(canvasState, { x: 20, y: 40, scale: 1 });
    applyCanvasTransformNow();
    const asset = insertCanvasAsset({ id: 'qa-library', kind: 'image', url: '/output/qa-import-library.svg',
      thumbnailUrl: '/output/qa-import-library-cover.svg', name: '测试资产', width: 1600, height: 800 }, { x: 40, y: 40 });
    selectCanvasNode(asset);
    return asset.dataset.id;
  });
  const waitForPaint = suffix => page.waitForFunction(suffix =>
    [...document.querySelectorAll('.canvas-node img')].some(img => img.naturalWidth && img.currentSrc.endsWith(suffix)),
  suffix, { timeout: 6000 });
  await waitForPaint('-library-cover.svg');
  assert.equal(await page.evaluate(id => getCanvasAssetCollection(getCanvasNode(id)).members[0].assetId, assetId), 'qa-library');
  await page.evaluate(() => {
    createCanvasImageFromGalleryDrop({ savedUrl: '/output/qa-import-history.svg', thumbnailUrl: '/output/qa-import-history-cover.svg',
      name: '测试历史', width: 1600, height: 800 }, { x: 500, y: 390 });
  });
  await waitForPaint('-history-cover.svg');
  const generatedId = await page.evaluate(() => {
    const generated = addCanvasImageGeneratorNode({ x: 610, y: 60 }, { focus: false });
    selectCanvasNode(generated);
    updateCanvasGenerationResult(generated, { savedUrl: '/output/qa-import-generated-old.svg', thumbnailUrl: '/output/qa-import-generated-old-cover.svg',
      name: '测试生成一', width: 1600, height: 800 });
    return generated.dataset.id;
  });
  await waitForPaint('-generated-old-cover.svg');
  const replacement = await page.evaluate(generated => {
    const node = getCanvasNode(generated);
    const img = node.querySelector('.canvas-node-result img');
    updateCanvasGenerationResult(node, { savedUrl: '/output/qa-import-generated-new.svg', thumbnailUrl: '/output/qa-import-generated-new-cover.svg',
      name: '测试生成二', width: 1600, height: 800 });
    return { sameImage: node.querySelector('.canvas-node-result img') === img, source: img.currentSrc };
  }, generatedId);
  assert.equal(replacement.sameImage, true);
  assert.match(replacement.source, /-generated-old-cover\.svg$/);
  await waitForPaint('-generated-new-cover.svg');
  assert.ok(!outputRequests.some(name => /qa-import-(library|history|generated-(old|new))\.svg$/.test(name)));

  const persisted = await page.evaluate(async () => {
    const sample = window.qaImportSamples;
    sample.running = false;
    clearCanvasSelection();
    const snapshot = serializeCanvasBoard();
    await saveCanvasBoardNow();
    const pending = canvasPagedStore.getPendingOperations().length;
    return { snapshot, pending, sample };
  });
  assert.equal(persisted.pending, 0);
  assert.ok(!JSON.stringify(persisted.snapshot).includes('blob:'));
  assert.ok(!JSON.stringify(persisted.snapshot).includes('qa-bendo-images.invalid'));
  assert.ok([...fixture.savedModels.values()].some(model => JSON.stringify(model).includes('persisted-large.png')));
  await page.reload({ waitUntil: 'domcontentloaded' });
  const restored = await page.evaluate(async () => {
    await AiOsModuleLoader.ensure(['canvas-runtime', 'canvas-node-generator', 'canvas-node-asset-collection', 'canvas-node-media']);
    const id = 'dom-scaling-mock-board';
    const response = await fetch(`/api/canvas/boards/${id}/viewport`);
    const { nodes, connections, boardRevision } = await response.json();
    canvasState.activeBoardId = id;
    restoreCanvasBoard({ id, nodes, connections, revision: boardRevision, viewport: { x: 20, y: 40, scale: 1 } });
    return serializeCanvasBoard();
  });
  assert.ok(JSON.stringify(restored).includes('persisted-large.png'));
  assert.ok(!JSON.stringify(restored).includes('blob:'));
  assert.equal(persisted.sample.brokenFrames, 0);
  assert.equal(persisted.sample.emptyFramesAfterPreview, 0);
  const gaps = persisted.sample.gaps.sort((a, b) => a - b);
  return {
    uploads: Object.fromEntries(uploads), peakUploads, downloaded,
    frameCount: gaps.length, frameP95Ms: gaps[Math.ceil(gaps.length * .95) - 1], longTasksMs: persisted.sample.longTasks,
    brokenFrames: persisted.sample.brokenFrames, emptyFramesAfterPreview: persisted.sample.emptyFramesAfterPreview,
    savedModels: fixture.savedModels.size, pending: persisted.pending, restoredAfterReload: true, previousGenerationRetained: replacement.sameImage,
  };
}

async function main() {
  const fixture = await openFixture({ width: 1440, height: 960, preparePage: async page => {
    if (process.env.SOURCE_OVERLAY !== '1') return;
    for (const [name, file] of [
      ['canvas-file-import.js', path.join(__dirname, 'design-sources/canvas-file-import.js')],
      ['image-resource-manager.js', path.join(__dirname, '../host-sources/app/image-resource-manager.js')],
    ]) await page.route(`**/${name}*`, route => route.fulfill({ contentType: 'application/javascript', body: fs.readFileSync(file) }));
  } });
  const { page } = fixture;
  let resumeUpload;
  const uploadGate = new Promise(resolve => { resumeUpload = resolve; });
  let uploads = 0;
  await page.route('**/api/upload-image', async route => {
    uploads++;
    await uploadGate;
    await route.fulfill({ json: { url: '/output/qa-progressive.svg', asset: { id: 'qa-persisted' } } });
  });
  await page.route('**/api/image-thumbnails?*', async route => {
    const source = new URL(route.request().url()).searchParams.get('source');
    await route.fulfill(source === '/output/qa-progressive.svg'
      ? { json: { item: { thumbnailUrl: '/output/qa-progressive-thumb.svg', width: 1600, height: 800 } } }
      : { json: {} });
  });
  await page.route('**/output/qa-progressive*.svg', async route => {
    await pause(250);
    await route.fulfill({ contentType: 'image/svg+xml', body: image });
  });
  try {
    await page.evaluate(async () => {
      await AiOsModuleLoader.ensure(['canvas-node-asset-collection', 'canvas-node-media']);
      Object.assign(canvasState, { x: 100, y: 100, scale: 1 });
      applyCanvasTransformNow();
    });
    await page.evaluate(image => {
      const transfer = new DataTransfer();
      transfer.items.add(new File([image], 'qa-progressive.svg', { type: 'image/svg+xml' }));
      document.querySelector('#infiniteCanvas').dispatchEvent(new DragEvent('drop', {
        bubbles: true, cancelable: true, dataTransfer: transfer, clientX: 160, clientY: 210,
      }));
    }, image);
    const node = page.locator('.canvas-node-asset-collection').last();
    await node.waitFor({ state: 'attached', timeout: 6000 }).catch(async error => {
      const state = await page.evaluate(() => ({
        prompts: document.querySelector('#infiniteCanvas')?.innerText.slice(0, 450),
        view: document.querySelector('#canvasView')?.className,
        import: typeof CanvasFileImport,
        work: typeof window.beginCanvasImageImport,
        activeElement: document.activeElement?.outerHTML.slice(0, 155),
        jobs: typeof canvasImageImportJobs !== 'undefined' ? canvasImageImportJobs.size : null,
      }));
      throw new Error(JSON.stringify({ errors: fixture.errors, state }), { cause: error });
    });
    // Capture the first rendered state while the upload response is held.
    await pause(600);
    const beforeUpload = await node.evaluate(node => ({
      liveImages: Array.from(node.querySelectorAll('img')).map(img => [img.getAttribute('src'), img.naturalWidth]),
      model: serializeCanvasNode(node), status: node.textContent,
    }));
    writeJSON(path.join(artifacts, 'pending-diagnostic.json'), { beforeUpload, uploads, errors: fixture.errors });
    resumeUpload();
    await page.waitForFunction(() => document.querySelector('.canvas-node-asset-single-image'), null, { timeout: 4500 })
      .catch(async error => { throw new Error(JSON.stringify({ status: await node.innerText(), errors: fixture.errors }), { cause: error }); });
    const immediatelyAfter = await node.evaluate(node => ({
      liveImages: Array.from(node.querySelectorAll('img')).map(img => [img.getAttribute('src'), img.naturalWidth]),
      status: node.textContent,
    }));
    writeJSON(path.join(artifacts, process.argv[2] === 'before' ? 'before.json' : 'after.json'),
      { beforeUpload, immediatelyAfter, uploads });
    assert.ok(beforeUpload.liveImages.some(([src, width]) => src?.startsWith('blob:') && width), '慢上传期间应已显示本地预览');
    assert.ok(immediatelyAfter.liveImages.some(([src, width]) => src && width), '正式素材接力期间应保留可见预览');
    await page.waitForFunction(() => {
      const node = document.querySelector('.canvas-node-asset-single-image');
      return node && !node.querySelector('.canvas-image-import-preview') && node.querySelector('img')?.naturalWidth > 0;
    }, null, { timeout: 7000 });
    assert.equal(await node.evaluate(node => getCanvasAssetCollection(node).members[0].assetId), 'qa-persisted');
    if (process.argv.includes('sources')) {
      const result = await checkOtherImports(fixture);
      writeJSON(path.join(artifacts, 'source-regression.json'), result);
      console.log(JSON.stringify(result));
    }
  } finally {
    resumeUpload();
    await fixture.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
