const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
process.env.AI_OS_TEST_URL ||= 'http://127.0.0.1:33200';
process.env.QA_RUNTIME_ROOT ||= path.resolve(__dirname, '../../AI-OS-Preview-Staging/video-hover-icon-centered-20261023-stage-r1/resources/app');
const { openFixture } = require('./dom-scaling-test-support.cjs');

const evidence = path.resolve(__dirname, '../.design/kandinsky-sr-20261205');
const imageName = 'qwen_edit_angle_1796352885221_440f6c9e.png';
const imageUrl = `/output/${imageName}`;
const source = process.env.QA_ORIGINAL_PNG || path.resolve(__dirname, '../AI-OS-Portable-1.0.5-win-x64/data/output', imageName);
const outputs = { '2x': 'results/2x-recovered.png', '4x': '4x-output.png' };
const screenshot = (page, name) => page.screenshot({ path: path.join(evidence, name), animations: 'disabled' });

async function main() {
  const fixture = await openFixture({ width: 1600, height: 1200 });
  const { page } = fixture;
  try {
    const submissions = [];
    const outputUrl = scale => `/output/kandinsky-sr-qa-${scale}.png`;
    await page.route(`**${imageUrl}`, route => route.fulfill({ path: source, contentType: 'image/png' }));
    for (const [scale, file] of Object.entries(outputs)) {
      await page.route(`**${outputUrl(scale)}`, route => route.fulfill({ path: path.join(evidence, file), contentType: 'image/png' }));
    }
    await page.route('**/api/kandinsky-sr', route => {
      if (route.request().method() === 'GET') return route.fulfill({ json: { available: true, scales: Object.keys(outputs) } });
      const body = route.request().postDataJSON();
      submissions.push(body);
      return route.fulfill({ json: { task_id: body.scale } });
    });
    await page.route('**/api/upscale/status?*', route => {
      const scale = new URL(route.request().url()).searchParams.get('id');
      return route.fulfill({ json: { status: 'success', progress: 100, images: [outputUrl(scale)] } });
    });
    const sourceId = await page.evaluate(async ({ imageUrl, imageName }) => {
      await AiOsModuleLoader.ensure(['tool-upscale']);
      const preview = await loadImageElement(imageUrl);
      const node = addCanvasImage(imageUrl, imageName, { x: 240, y: 180 }, { reusableImage: preview, assetId: 'qa-quality-image' });
      window.qualityNode = node;
      selectCanvasNode(node);
      return node.dataset.id;
    }, { imageUrl, imageName });
    const sourceNode = page.locator(`.canvas-node[data-id="${sourceId}"]`);
    const quality = sourceNode.locator('[data-flora-action="quality"]');
    await quality.waitFor({ state: 'visible' });
    assert.equal((await quality.locator('.flora-node-action-caption').textContent()).trim(), '画质');
    await quality.click();
    const menu = page.locator('.flora-image-quality-menu');
    await menu.waitFor({ state: 'visible' });
    assert.deepEqual(await menu.getByRole('menuitem').allTextContents(), ['放大', '高清']);
    const anchor = await quality.boundingBox();
    const menuBounds = await menu.boundingBox();
    assert.ok(menuBounds.y + menuBounds.height < anchor.y);
    assert.ok(Math.abs(anchor.x - menuBounds.x) < 4);
    await screenshot(page, 'ui-menu.png');
    await quality.locator('.flora-node-action-caption').click();
    await menu.waitFor({ state: 'hidden' });
    await quality.click();
    const sourceState = () => page.evaluate(() => {
      const node = window.qualityNode;
      return { scale: canvasState.scale, mounted: node.isConnected,
        model: ['id', 'x', 'y', 'width', 'height', 'zOrder', 'imageSrc'].map(key => node.dataset[key]) };
    });
    const beforeZoom = await sourceState();
    await page.mouse.move(770, 370);
    await page.mouse.wheel(0, 80);
    await page.waitForFunction(scale => window.CanvasAppliedViewport?.scale !== scale
      && window.CanvasAppliedViewport?.scale === canvasState.scale, beforeZoom.scale);
    await quality.evaluate(button => Promise.allSettled(button.closest('.flora-node-toolbar').getAnimations().map(animation => animation.finished)));
    const afterZoom = await sourceState();
    assert.equal(afterZoom.mounted, true);
    assert.deepEqual(afterZoom.model, beforeZoom.model);
    const zoomedAnchor = await quality.boundingBox();
    const zoomedMenu = await menu.boundingBox();
    assert.ok(Math.abs(zoomedMenu.x - zoomedAnchor.x) < 4);
    assert.ok(zoomedMenu.y + zoomedMenu.height < zoomedAnchor.y);
    assert.ok(Math.abs(menuBounds.width - zoomedMenu.width) < 2);
    await screenshot(page, 'ui-menu-zoom.png');
    await page.locator('body').dispatchEvent('pointerdown', { bubbles: true });
    await menu.waitFor({ state: 'hidden' });
    await quality.click();
    await menu.waitFor({ state: 'visible' });
    await menu.getByRole('menuitem', { name: '放大' }).click();
    const upscale = page.locator('.flora-node-tool-panel[data-flora-tool="upscale"]');
    await upscale.waitFor({ state: 'visible' });
    assert.equal(await upscale.locator('strong').textContent(), '放大图片');
    assert.equal(await upscale.locator('.flora-node-tool-field > span').textContent(), '目标长边');
    assert.deepEqual(await upscale.locator('select option').evaluateAll(options => options.map(option => option.value)), ['2048', '4096']);
    assert.equal(await upscale.locator('select').inputValue(), '2048');
    await screenshot(page, 'ui-seedvr2.png');
    await upscale.getByRole('button', { name: '取消' }).click();
    await quality.click();
    await menu.getByRole('menuitem', { name: '高清' }).click();
    const kandinsky = page.locator('.flora-node-tool-panel[data-flora-tool="kandinsky-sr"]');
    await kandinsky.waitFor({ state: 'visible' });
    assert.equal(await kandinsky.locator('strong').textContent(), '高清图片');
    assert.equal(await kandinsky.locator('.flora-node-tool-field > span').textContent(), '放大倍率');
    assert.deepEqual(await kandinsky.locator('select option').evaluateAll(options => options.map(option => option.value)), ['2x', '4x']);
    assert.equal(await kandinsky.locator('select').inputValue(), '4x');
    assert.equal(await page.locator('.flora-node-tool-panel[data-flora-tool="upscale"]').count(), 0);
    await screenshot(page, 'ui-panel.png');
    const results = [];
    for (const [index, scale] of Object.keys(outputs).entries()) {
      if (index > 0) {
        await page.evaluate(() => selectCanvasNode(window.qualityNode));
        await quality.click();
        await menu.getByRole('menuitem', { name: '高清' }).click();
        assert.equal(await kandinsky.locator('select').inputValue(), '4x');
      }
      await kandinsky.locator('select').selectOption(scale);
      await kandinsky.getByRole('button', { name: '执行' }).click();
      const handle = await page.waitForFunction(({ url, sourceId }) => {
        const node = document.querySelector(`.canvas-node[data-result-src="${url}"]`);
        if (!node || node.dataset.generating === 'true' || !node.dataset.resultSrc) return false;
        const painted = [...node.querySelectorAll('.canvas-node-result img')].some(img => img.complete && img.naturalWidth > 0
          && ['preview', 'thumbnail', 'original'].includes(img.dataset.imagePaintQuality));
        if (!painted) return false;
        const history = window.FloraGenerationHistory.serialize(node).generationHistory;
        const linked = canvasState.connections.some(edge => edge.from === sourceId && edge.to === node.dataset.id);
        const item = history?.find(entry => entry.savedUrl === url);
        const size = item?.actualSize;
        return linked && size?.width > 0 && { id: node.dataset.id, size };
      }, { url: outputUrl(scale), sourceId }, { timeout: 20000 });
      const result = await handle.jsonValue();
      const width = scale === '2x' ? 2496 : 4992;
      assert.deepEqual(result.size, { width, height: width });
      results.push({ scale, ...result });
      await screenshot(page, `ui-result-${scale}.png`);
    }
    await page.evaluate(() => saveCanvasBoardNow());
    assert.deepEqual(submissions.map(({ image, scale }) => ({ image, scale })), Object.keys(outputs).map(scale => ({ image: imageUrl, scale })));
    for (const { id, scale, size } of results) {
      const saved = fixture.savedModels.get(id);
      assert.equal(saved?.resultSrc, outputUrl(scale));
      assert.ok(saved.generationHistory?.some(item => item.savedUrl === outputUrl(scale) && item.actualSize.width === size.width));
      assert.ok([...fixture.savedConnections.values()].some(edge => edge.from === sourceId && edge.to === id));
    }
    const savedSource = fixture.savedModels.get(sourceId);
    assert.equal(savedSource?.imageSrc, imageUrl);
    assert.equal(savedSource.assetId, 'qa-quality-image');
    const zOrders = results.map(({ id }) => Number(fixture.savedModels.get(id).zOrder));
    assert.ok(zOrders[1] > zOrders[0], 'The later result remains above an earlier result at the same position.');
    assert.deepEqual(fixture.errors, []);
    fs.writeFileSync(path.join(evidence, 'ui-replay.json'), JSON.stringify({ sourceId, source: imageUrl, submissions, results,
      zOrders, zoom: { before: beforeZoom.scale, after: afterZoom.scale, sourceModelUnchanged: true }, browser: fixture.browserVersion }, null, 2));
    console.log('固定 33200 菜单、SeedVR2、高清参数、两档结果回填、历史和保存通过');
  } finally {
    await fixture.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
