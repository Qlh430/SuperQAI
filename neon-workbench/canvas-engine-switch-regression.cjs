const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

process.env.AI_OS_TEST_URL ||= 'http://127.0.0.1:33200';
process.env.QA_RUNTIME_ROOT ||= path.resolve(__dirname, '../../AI-OS-Preview-Staging/video-hover-icon-centered-20261023-stage-r1/resources/app');
const { openFixture } = require('./dom-scaling-test-support.cjs');
const { buildService } = require('./qwen-image21-service-regression.cjs');
const evidence = path.resolve(__dirname, '../.design/canvas-engine-switch-0405');
const imagePaths = [
  process.env.QA_ENGINE_IMAGE_ONE, process.env.QA_ENGINE_IMAGE_TWO,
  process.env.QA_ENGINE_IMAGE_LANDSCAPE, process.env.QA_ENGINE_IMAGE_SQUARE,
];
const urls = [
  '/output/qa-engine-picture-one.png', '/output/qa-engine-picture-two.png',
  '/output/qa-engine-landscape.png', '/output/qa-engine-square.png',
];
const referenceUrls = urls.slice(0, 2);

async function main() {
  assert.ok(imagePaths.every(file => file && fs.existsSync(file)), 'Supply the two original QA images.');
  fs.mkdirSync(evidence, { recursive: true });
  const fixture = await openFixture({ width: 1440, height: 990, async preparePage(page) {
    if (process.env.SOURCE_OVERLAY !== '1') return;
    const { compileGeneratorComposer } = await import('./component-deploy.mjs');
    const body = compileGeneratorComposer(__dirname);
    await page.route('**/flora-generator-composer.js*', route => route.fulfill({ contentType: 'application/javascript', body }));
    await page.route('**/canvas-comfy-node-renderer.js*', route => route.fulfill({
      contentType: 'application/javascript',
      path: path.join(__dirname, 'design-sources/canvas-comfy-node-renderer.js'),
    }));
  } });
  const { page } = fixture;
  const baseline = process.argv.includes('--baseline');
  const requests = [];
  const catalog = [
    { id: 'gpt-image-1', modelId: 'gpt-image-1', providerId: 'qa-provider', providerName: 'QA API 服务商', capabilities: ['image.generate', 'image.edit'] },
    { id: 'qa-text-to-image', modelId: 'qa-text-to-image', providerId: 'qa-provider', providerName: 'QA API 服务商', capabilities: ['image.generate'] },
  ];
  let deferCatalog;
  try {
    await fixture.context.grantPermissions(['clipboard-read', 'clipboard-write']);
    for (const [index, url] of urls.entries()) {
      await page.route('**' + url, route => route.fulfill({ path: imagePaths[index], contentType: 'image/png' }));
    }
    await page.route('**/api/image-models', async route => {
      if (deferCatalog) await deferCatalog;
      await route.fulfill({ json: { models: catalog, candidates: catalog, defaultModel: catalog[0].id,
        resolutions: { 'gpt-image-1': ['1'] }, revision: 1 } });
    });
    await page.route('**/api/image-jobs', async route => {
      const body = route.request().postDataJSON();
      requests.push({ endpoint: '/api/image-jobs', body });
      await route.fulfill({ status: 400, json: { code: 'invalid_request', error: 'QA 拦截请求' } });
    });
    await page.route('**/api/qwen-image21', async route => {
      const body = route.request().postDataJSON();
      const comfy = buildService();
      comfy.tasks.set('task-1', { status: 'running', ownerUserId: 'qa' });
      await comfy.service.runQwenImage21Task('task-1', body, 'edit');
      const graph = comfy.submitted[0];
      assert.equal(graph['571'].inputs.value, body.prompt);
      assert.deepEqual(comfy.uploadedInputs, body.images);
      const slots = body.images.map((url, index) => {
        const key = `images.image_${index + 1}`;
        const scale = graph['497'].inputs[key];
        const load = graph[scale[0]].inputs.image[0];
        assert.equal(graph[load].inputs.image, comfy.uploadedNames[index]);
        return { key, load, url };
      });
      requests.push({ endpoint: '/api/qwen-image21', body, slots });
      await route.fulfill({ status: 400, json: { error: 'QA 拦截请求' } });
    });
    await page.evaluate(() => loadImageModels());
    const ids = await page.evaluate(paths => {
      const target = addCanvasImageGeneratorNode({ x: 0, y: 0 }, { focus: false });
      const sources = paths.map((src, index) => {
        const node = addCanvasImage(src, `真实参考 ${index + 1}`, { x: -455, y: index * 315 });
        node.dataset.assetId = `qa-engine-original-${index + 1}`;
        syncCanvasNodeModel(node);
        CanvasReferenceBridge.add({ targetNodeId: target.dataset.id, sourceNodeId: node.dataset.id });
        return node.dataset.id;
      });
      Object.assign(canvasState, { x: 675, y: 145, scale: .9 });
      applyCanvasTransformNow();
      selectCanvasNode(target);
      return { target: target.dataset.id, sources };
    }, referenceUrls);
    const node = page.locator(`.canvas-node[data-id="${ids.target}"]`);
    const editor = node.getByRole('textbox', { name: '提示词', exact: true });
    const engine = node.locator('select.flora-generation-mode');
    const picker = page.locator('.flora-reference-picker.is-prompt-mention:visible');
    const chips = editor.locator('.flora-prompt-mention-chip');
    await editor.fill('按照以下参考图组合 ');
    const choose = async label => {
      await editor.press('End');
      await node.getByRole('button', { name: '@ 引用素材', exact: true }).click();
      await picker.getByRole('button', { name: new RegExp(label) }).click();
      await picker.waitFor({ state: 'hidden' });
    };
    await choose('真实参考 1');
    await choose('真实参考 2');
    if (!baseline) await node.evaluate((element, src) => {
      FloraGenerationHistory.add(element, { id: 'qa-prior-result', kind: 'image', src, savedUrl: src, assetId: 'qa-prior-asset' });
      updateCanvasGenerationResult(element, { src, assetId: 'qa-prior-asset' });
      FloraVisualPresets.write(element, {
        stylePreset: 'D03', filterPreset: 'FG11', functionPreset: 'FN02', cameraControl: { camera: 'CAM01' },
      });
    }, urls[1]);
    const modelPicker = node.locator('.image-model-picker-trigger');
    if (!baseline) {
      await modelPicker.click();
      const apiList = page.locator('.image-model-picker-row[data-model-id]:visible');
      assert.deepEqual(await apiList.evaluateAll(rows => rows.map(row => row.dataset.modelId).sort()), catalog.map(model => model.id).sort());
      await page.screenshot({ path: path.join(evidence, '01-api-models.png') });
      await apiList.filter({ hasText: 'gpt-image-1' }).locator('.image-model-picker-choice').click();
      await modelPicker.click();
      await node.evaluate(element => {
        const size = element.querySelector('.canvas-node-size');
        size.value = '1536x1024';
        size.dispatchEvent(new Event('change', { bubbles: true }));
      });
    }
    const snapshot = () => node.evaluate(element => ({
      engine: element.dataset.canvasEngine,
      shownEngine: element.querySelector('.flora-generation-mode')?.value,
      modelOptions: [...element.querySelector('.canvas-node-model').options].map(option => option.value),
      model: element.querySelector('.canvas-node-model').value,
      size: element.querySelector('.canvas-node-size, .canvas-comfy-aspect')?.value,
      prompt: element.querySelector('.canvas-node-prompt')?.value,
      mentions: JSON.parse(element.dataset.promptMentions),
      result: element.dataset.resultSrc,
      geometry: {
        width: Number(element.dataset.width),
        height: Number(element.dataset.height),
        ratio: Number(element.dataset.width) / Number(element.dataset.height),
      },
      image: (() => {
        const image = element.querySelector('.flora-node-result-area .canvas-node-result:not([hidden]) img');
        return image ? { width: image.naturalWidth, height: image.naturalHeight, ratio: image.naturalWidth / image.naturalHeight } : null;
      })(),
      history: FloraGenerationHistory.serialize(element),
      presets: FloraVisualPresets.serialize(element),
      resolution: element.dataset.canvasEngine === 'comfyui' ? element.dataset.comfyTier : element.dataset.canvasResolution,
      refOrder: getCanvasNodeRefOrder(element),
      status: element.querySelector('.canvas-node-status')?.textContent || '',
    }));
    const before = await snapshot();
    if (!baseline) assert.ok(Math.abs(before.geometry.ratio - before.image.ratio) < 0.002,
      `An existing image must determine node geometry independently of the API output size: ${JSON.stringify({geometry:before.geometry,image:before.image,size:before.size})}`);
    assert.deepEqual(await chips.allTextContents(), ['@图片1', '@图片2']);
    const screenshot = name => page.screenshot({ path: path.join(evidence, name + '.png') });
    await screenshot(baseline ? 'before-api' : '01-api');
    let completeCatalog;
    deferCatalog = new Promise(resolve => { completeCatalog = resolve; });
    const catalogRequest = page.waitForRequest('**/api/image-models');
    await page.evaluate(() => { window.__qaCatalogRefresh = loadImageModels({ preserveSelection: true }); });
    await catalogRequest;
    if (!baseline) assert.equal(await page.locator('.image-model-picker-popover:visible').count(), 1, 'API picker is visibly open before switching');
    const apiPickerMounts = await page.locator('#canvasEditorScreen > .image-model-picker-popover').count();
    await engine.selectOption('comfyui');
    const after = await snapshot();
    if (baseline) {
      const apiModel = node.locator('.image-model-picker-trigger');
      await apiModel.click();
      await screenshot('before-mixed-engine');
      fs.writeFileSync(path.join(evidence, 'before.json'), JSON.stringify({ before, after }, null, 2));
    }
    assert.equal(after.engine, 'comfyui', JSON.stringify(after));
    assert.equal(after.shownEngine, 'comfyui');
    assert.deepEqual(after.modelOptions, ['qwen-image21']);
    assert.equal(after.prompt, before.prompt);
    assert.deepEqual(after.mentions, before.mentions);
    assert.equal(after.result, before.result);
    assert.deepEqual(after.history, before.history);
    assert.equal(await page.locator('.image-model-picker-popover:visible').count(), 0, 'API model picker closes with the API engine');
    assert.equal(apiPickerMounts, 1, 'the canvas API model picker is portaled while open');
    assert.equal(await page.locator('#canvasEditorScreen > .image-model-picker-popover').count(), 0,
      'the portaled API model picker is destroyed with the API engine');
    assert.ok(Object.keys(before.presets).length);
    assert.deepEqual(after.presets, before.presets);
    assert.deepEqual(after.refOrder, before.refOrder);
    assert.match(after.size, /^3:2/);
    const portraitGeometry = after.geometry;
    completeCatalog();
    deferCatalog = null;
    await page.evaluate(() => window.__qaCatalogRefresh);
    assert.deepEqual((await snapshot()).modelOptions, ['qwen-image21']);
    assert.equal(await modelPicker.count(), 0);
    await node.locator('.canvas-comfy-mode').focus();
    await screenshot('02-comfyui-model');
    const run = () => node.evaluate(element => runCanvasImageEdit(element));
    await run();
    assert.deepEqual(requests[0].body.images, referenceUrls);
    assert.match(requests[0].body.prompt, /@图片1@图片2/);
    assert.deepEqual(requests[0].slots.map(slot => slot.key), ['images.image_1', 'images.image_2']);
    assert.deepEqual(await chips.allTextContents(), ['@图片1', '@图片2']);
    await node.evaluate(element => {
      const aspect = element.querySelector('.canvas-comfy-aspect');
      aspect.value = '16:9 (Widescreen)';
      aspect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const portraitWithNextWideFrame = await snapshot();
    assert.deepEqual(portraitWithNextWideFrame.geometry, portraitGeometry);
    assert.ok(Math.abs(portraitWithNextWideFrame.geometry.ratio - portraitWithNextWideFrame.image.ratio) < .002);
    await screenshot('02-comfyui');
    await node.evaluate(element => {
      const select = element.querySelector('.canvas-comfy-megapixels');
      select.value = [...select.options].find(option => option.textContent === '4K').value;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    for (let iteration = 0; iteration < 3; iteration++) {
      await engine.selectOption('api');
      assert.equal((await snapshot()).model, 'gpt-image-1');
      assert.equal((await snapshot()).resolution, '1');
      assert.deepEqual((await snapshot()).mentions, before.mentions);
      await engine.selectOption('comfyui');
      assert.deepEqual((await snapshot()).modelOptions, ['qwen-image21']);
      assert.equal((await snapshot()).resolution, '4');
    }
    await engine.selectOption('api');
    await run();
    assert.equal(requests[1].body.model, 'gpt-image-1');
    assert.deepEqual(requests[1].body.reference_images.map(image => image.url), referenceUrls);
    assert.match(requests[1].body.prompt, /@图片1@图片2/);
    await modelPicker.click();
    await page.locator('.image-model-picker-row[data-model-id="qa-text-to-image"]:visible .image-model-picker-choice').click();
    const unsupported = await run();
    assert.equal(unsupported.code, 'unsupported_prompt_reference');
    assert.equal(requests.length, 2);
    assert.deepEqual((await snapshot()).mentions, before.mentions);
    await modelPicker.click();
    await page.locator('.image-model-picker-row[data-model-id="gpt-image-1"]:visible .image-model-picker-choice').click();
    await node.evaluate(element => { element.dataset.imageDependencyState = 'running'; });
    await engine.selectOption('comfyui');
    assert.equal((await snapshot()).shownEngine, 'api');
    assert.equal((await snapshot()).engine, 'api');
    assert.deepEqual((await snapshot()).mentions, before.mentions);
    await node.evaluate(element => { delete element.dataset.imageDependencyState; });
    await editor.press('Control+a');
    await editor.press('Control+c');
    assert.match(await page.evaluate(() => navigator.clipboard.readText()), /图1图2/);
    await node.evaluate((element, sourceIds) => {
      const refs = getCanvasIncomingReferenceMaterials(element.dataset.id);
      CanvasReferenceBridge.sort({ targetNodeId: element.dataset.id,
        fromKey: refs.find(ref => ref.sourceNodeId === sourceIds[1]).key,
        toKey: refs.find(ref => ref.sourceNodeId === sourceIds[0]).key, placement: 'before' });
    }, ids.sources);
    assert.deepEqual(await chips.locator('img').evaluateAll(images => images.map(img => img.getAttribute('src'))), [...referenceUrls].reverse());
    await engine.selectOption('comfyui');
    await editor.press('Control+a');
    await editor.press('Control+v');
    assert.deepEqual(await chips.allTextContents(), ['@图片1', '@图片2']);
    assert.deepEqual(await chips.locator('img').evaluateAll(images => images.map(img => img.getAttribute('src'))), [...referenceUrls].reverse());
    await choose('真实参考 1');
    assert.deepEqual(await chips.allTextContents(), ['@图片1', '@图片2', '@图片2']);
    await chips.last().evaluate(chip => {
      const range = document.createRange();
      range.selectNode(chip);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
    });
    await editor.press('Backspace');
    assert.deepEqual(await chips.allTextContents(), ['@图片1', '@图片2']);
    const edited = await snapshot();
    const saved = await page.evaluate(async () => {
      await saveCanvasBoardNow({ recordUndo: false });
      return serializeCanvasBoard();
    });
    const stored = fixture.savedModels.get(ids.target);
    assert.equal(stored.kind, 'comfy');
    assert.equal(stored.imageEngineSettings.api.canvasModel, 'gpt-image-1');
    assert.deepEqual(stored.promptMentions, edited.mentions);
    assert.deepEqual(stored.generationHistory, before.history.generationHistory);
    assert.equal(saved.connections.filter(connection => connection.to === ids.target).length, 2);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.evaluate(async ({ board, target }) => {
      await AiOsModuleLoader.ensure(['canvas-runtime', 'canvas-node-generator', 'canvas-node-comfy']);
      const surface = document.createElement('div');
      surface.id = 'neonEngineSurface';
      surface.style.cssText = 'position:fixed;inset:0;z-index:2147483000;display:flex;flex-direction:column';
      const view = document.querySelector('#canvasView');
      surface.append(view);
      document.body.append(surface);
      view.hidden = false;
      view.classList.add('active');
      document.body.classList.add('canvas-surface-open');
      await loadCanvasBoards();
      await loadImageModels();
      canvasState.activeBoardId = board.id;
      showCanvasEditor();
      restoreCanvasBoard(board);
      const node = getCanvasNode(target) || ensureCanvasNodeMounted(target);
      if (!node) throw new Error(`Unable to restore ${target} on ${board.id}: ${board.nodes.map(item => item.id)}`);
      selectCanvasNode(node);
    }, { board: { ...saved, nodes: [...fixture.savedModels.values()], connections: [...fixture.savedConnections.values()] }, target: ids.target });
    const restored = await snapshot();
    assert.equal(restored.engine, 'comfyui');
    assert.deepEqual(restored.mentions, edited.mentions);
    assert.equal(restored.prompt, edited.prompt);
    assert.deepEqual(restored.history, before.history);
    assert.deepEqual(restored.presets, before.presets);
    assert.equal(restored.resolution, '4');
    assert.deepEqual(restored.refOrder, edited.refOrder);
    await engine.selectOption('api');
    assert.equal((await snapshot()).model, 'gpt-image-1');
    assert.deepEqual(await chips.allTextContents(), ['@图片1', '@图片2']);
    await screenshot('03-restored-api');
    // An incompatible target must leave references and the original prompt intact.
    await engine.selectOption('comfyui');
    await node.evaluate((element, original) => {
      for (let index = 0; index < 7; index++) {
        const image = addCanvasImage(original, `额外参考 ${index + 1}`, { x: -1200, y: 360 * index });
        CanvasReferenceBridge.add({ targetNodeId: element.dataset.id, sourceNodeId: image.dataset.id });
      }
    }, urls[0]);
    const tooMany = await run();
    assert.match(tooMany.error, /最多支持 8 张参考图，当前有 9 张/);
    assert.equal(requests.length, 2);
    assert.equal((await snapshot()).prompt, edited.prompt);
    const geometryCases = [];
    for (const [index, nextAspect] of [[2, '16:9 (Widescreen)'], [3, '2:3 (Portrait Photo)']]) {
      const target = await page.evaluate(async ({ index, src, size }) => {
        await AiOsModuleLoader.ensure(['canvas-node-generator', 'canvas-node-comfy']);
        const node = addCanvasImageGeneratorNode({ x: 240 + (index - 2) * 420, y: 220 }, { focus: false });
        const model = node.querySelector('.canvas-node-model');
        const sizeSelect = node.querySelector('.canvas-node-size');
        if (model && [...model.options].some(option => option.value === 'gpt-image-1')) model.value = 'gpt-image-1';
        if (sizeSelect) {
          fillCanvasNodeSizeSelect(sizeSelect, size, 'gpt-image-1');
          sizeSelect.value = size;
          node.dataset.canvasSize = size;
        }
        selectCanvasNode(node);
        FloraGenerationHistory.add(node, { id: `qa-existing-${index}`, kind: 'image', src, savedUrl: src });
        updateCanvasGenerationResult(node, { src });
        window.CanvasFloraNodeShell?.syncImagePreview?.(node, true);
        return node.dataset.id;
      }, {
        index,
        src: urls[index],
        size: index === 2 ? '1536x1024' : '1024x1024',
      });
      const targetNode = page.locator(`.canvas-node[data-id="${target}"]`);
      const resultImage = targetNode.locator('.flora-node-result-area .canvas-node-result:not([hidden]) img');
      await resultImage.waitFor({ state: 'attached' });
      await page.waitForFunction(src => {
        const image = document.querySelector(`.canvas-node[data-id="${src.target}"] .flora-node-result-area .canvas-node-result:not([hidden]) img`);
        return image?.complete && image.naturalWidth > 0;
      }, { target }, { timeout: 10000 });
      const aspectSample = await targetNode.evaluate(node => {
        const image = node.querySelector('.flora-node-result-area .canvas-node-result:not([hidden]) img');
        return {
          width: Number(node.dataset.width), height: Number(node.dataset.height),
          naturalWidth: image.naturalWidth, naturalHeight: image.naturalHeight,
          source: image.currentSrc,
        };
      });
      const expectedRatio = index === 2 ? 1536 / 1024 : 1;
      assert.ok(Math.abs(aspectSample.width / aspectSample.height - expectedRatio) < .002,
        `Image result ratio mismatch before engine switch: ${JSON.stringify(aspectSample)}`);
      const beforeGeometry = await targetNode.evaluate(node => ({
        x: Number(node.dataset.x), y: Number(node.dataset.y),
        width: Number(node.dataset.width), height: Number(node.dataset.height),
        resultSrc: node.dataset.resultSrc,
      }));
      await targetNode.locator('select.flora-generation-mode').selectOption('comfyui');
      const afterSwitch = await targetNode.evaluate(node => ({
        x: Number(node.dataset.x), y: Number(node.dataset.y),
        width: Number(node.dataset.width), height: Number(node.dataset.height),
      }));
      assert.deepEqual(afterSwitch, {
        x: beforeGeometry.x, y: beforeGeometry.y,
        width: beforeGeometry.width, height: beforeGeometry.height,
      });
      await targetNode.evaluate(node => selectCanvasNode(node));
      await targetNode.evaluate((node, aspect) => {
        const select = node.querySelector('.canvas-comfy-aspect');
        select.value = aspect;
        select.dispatchEvent(new Event('change', { bubbles: true }));
      }, nextAspect);
      const afterNextFrame = await targetNode.evaluate(node => ({
        width: Number(node.dataset.width), height: Number(node.dataset.height),
        image: (() => {
          const image = node.querySelector('.flora-node-result-area .canvas-node-result:not([hidden]) img');
          return { width: image.naturalWidth, height: image.naturalHeight };
        })(),
      }));
      assert.ok(Math.abs(afterNextFrame.width / afterNextFrame.height - afterNextFrame.image.width / afterNextFrame.image.height) < .002,
        `Existing image geometry changed with the next output aspect: ${JSON.stringify({afterNextFrame,beforeGeometry,index})}`);
      assert.equal(afterNextFrame.width, beforeGeometry.width);
      assert.equal(afterNextFrame.height, beforeGeometry.height);
      await targetNode.locator('select.flora-generation-mode').selectOption('api');
      const afterSwitchBack = await targetNode.evaluate(node => ({
        x: Number(node.dataset.x), y: Number(node.dataset.y),
        width: Number(node.dataset.width), height: Number(node.dataset.height),
      }));
      assert.deepEqual(afterSwitchBack, afterSwitch);
      geometryCases.push({ source: imagePaths[index], dimensions: afterNextFrame.image, geometry: afterSwitch, nextAspect });
      await page.screenshot({ path: path.join(evidence, `04-aspect-${index === 2 ? 'landscape' : 'square'}.png`) });
    }
    const blankId = await page.evaluate(() => {
      const node = addCanvasImageGeneratorNode({ x: 500, y: 700 }, { focus: false });
      selectCanvasNode(node);
      const size = node.querySelector('.canvas-node-size');
      fillCanvasNodeSizeSelect(size, '1024x1536', 'gpt-image-1');
      size.value = '1024x1536';
      node.dataset.canvasSize = size.value;
      size.dispatchEvent(new Event('change', { bubbles: true }));
      return node.dataset.id;
    });
    const blankNode = page.locator(`.canvas-node[data-id="${blankId}"]`);
    const blankApi = await blankNode.evaluate(node => ({
      x: Number(node.dataset.x), y: Number(node.dataset.y),
      width: Number(node.dataset.width), height: Number(node.dataset.height),
    }));
    assert.ok(Math.abs(blankApi.width / blankApi.height - 2 / 3) < .002);
    await blankNode.locator('select.flora-generation-mode').selectOption('comfyui');
    const blankComfy = await blankNode.evaluate(node => ({
      x: Number(node.dataset.x), y: Number(node.dataset.y),
      width: Number(node.dataset.width), height: Number(node.dataset.height),
    }));
    assert.ok(Math.abs(blankComfy.width / blankComfy.height - 2 / 3) < .002);
    await blankNode.evaluate(node => {
      const aspect = node.querySelector('.canvas-comfy-aspect');
      aspect.value = '16:9 (Widescreen)';
      aspect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const blankWide = await blankNode.evaluate(node => ({
      x: Number(node.dataset.x), y: Number(node.dataset.y),
      width: Number(node.dataset.width), height: Number(node.dataset.height),
    }));
    assert.ok(Math.abs(blankWide.width / blankWide.height - 16 / 9) < .002,
      `Blank ComfyUI geometry did not follow its output aspect: ${JSON.stringify({blankWide,aspect:await blankNode.locator('.canvas-comfy-aspect').inputValue()})}`);
    assert.equal(blankWide.x, blankComfy.x);
    assert.equal(blankWide.y, blankComfy.y);
    assert.deepEqual(fixture.errors, []);
    const originals = imagePaths.map((file, index) => {
      const bytes = fs.readFileSync(file);
      return { url: urls[index], bytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
    });
    fs.writeFileSync(path.join(evidence, 'requests-and-restore.json'), JSON.stringify({ before, after, restored, requests, originals, geometryCases, blankGeometry: { api: blankApi, comfy: blankComfy, changedAspect: blankWide }, unsupported, tooMany }, null, 2));
    console.log(JSON.stringify({ requests: requests.map(request => request.endpoint), originals, geometryCases, blankGeometry: { api: blankApi, comfy: blankComfy, changedAspect: blankWide }, restored: restored.engine, unsupported, tooMany }, null, 2));
  } finally {
    await fixture.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
