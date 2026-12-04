const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

process.env.AI_OS_TEST_URL = 'http://127.0.0.1:33200';
process.env.QA_RUNTIME_ROOT ||= path.resolve(__dirname, '../../AI-OS-Preview-Staging/video-hover-icon-centered-20261023-stage-r1/resources/app');
const { openFixture } = require('./dom-scaling-test-support.cjs');
const { createImageGenerationService } = require('../host-sources/app/image-generation-service.js');
const { buildService: buildComfyFixture } = require('./qwen-image21-service-regression.cjs');
const output = path.resolve(__dirname, '../.design/prompt-reference-position-20261203');
const letters = ['A', 'B', 'C', 'D', 'E'];
const url = name => `/output/reference-position-${name}.png`;
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

async function inspectProviderRequest(body, files) {
  let outbound;
  const adapter = createImageGenerationService({
    routing: { getProviderTaskRequirements: () => ({ intent: 'image.edit' }) },
    getPublicProviderModelCatalog: () => ({ models: [] }), findPublicProviderCatalogModel: () => null,
    isMidjourneyImageModel: () => false, validateImageOutputRequest: () => ({ supported: true }),
    mediaProviderBridge: { editImage: async request => { outbound = request; throw new Error('截获模型请求'); } },
    getNanoBananaImageOptions: () => ({}), imageReferenceToFile: async url => ({ blob: new Blob([files[url]], { type: 'image/svg+xml' }) }),
    getOpenAIEditMaskRef: () => null, ensurePngFilename: name => name, saveGeneratedImages: () => [],
    providerExecutionHttpStatus: () => 400, isAmbiguousSubmissionError: () => false,
  });
  await adapter.execute(body);
  assert.equal(outbound.prompt, body.prompt);
  const hashes = outbound.inputImages.map(data => sha256(Buffer.from(data.split(',')[1], 'base64')));
  assert.deepEqual(hashes, body.reference_images.map(ref => sha256(files[ref.url])));
  return hashes;
}

async function main() {
  fs.mkdirSync(output, { recursive: true });
  const fixture = await openFixture({ width: 1440, height: 960 });
  const { page } = fixture;
  const requests = [];
  const workflows = [];
  let releaseFirstRequest, markFirstRequest;
  const firstResponse = new Promise(resolve => { releaseFirstRequest = resolve; });
  const firstRequest = new Promise(resolve => { markFirstRequest = resolve; });
  const files = Object.fromEntries([...letters, 'F'].map((name, index) => [url(name),
    `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="160"><rect width="160" height="160" fill="${['#526d85', '#9a7946', '#587563', '#825863', '#897839', '#535592'][index]}"/><text x="80" y="104" fill="white" text-anchor="middle" font-size="76">${name}</text></svg>`]));
  await page.route('**/output/reference-position-*', route => route.fulfill({ contentType: 'image/svg+xml', body: files[new URL(route.request().url()).pathname] }));
  await page.route('**/api/image-jobs', async route => {
    const body = route.request().postDataJSON();
    for (const ref of body.reference_images) assert.ok(files[ref.url], ref.url);
    const providerInputSha256 = await inspectProviderRequest(body, files);
    requests.push({ endpoint: '/api/image-jobs', prompt: body.prompt, providerInputSha256, refs: body.reference_images.map(ref => ({
      assetId: ref.assetId, sourceNodeId: ref.sourceNodeId, url: ref.url,
      sha256: sha256(files[ref.url]),
    })) });
    if (requests.length === 1) {
      markFirstRequest();
      await firstResponse;
    }
    await route.fulfill({ status: 400, json: { error: '验收拦截，未执行生成。', code: 'invalid_request' } });
  });
  await page.route('**/api/qwen-image21', async route => {
    const body = route.request().postDataJSON();
    const comfy = buildComfyFixture();
    comfy.tasks.set('task-1', { status: 'running', ownerUserId: 'qa' });
    await comfy.service.runQwenImage21Task('task-1', body, 'edit');
    const graph = comfy.submitted[0];
    assert.equal(graph['571'].inputs.value, body.prompt);
    assert.deepEqual(comfy.uploadedInputs, body.images);
    const slots = body.images.map((url, index) => {
      const encoderKey = `images.image_${index + 1}`;
      const enhancerKey = index ? `图片${index + 1}` : '图片';
      const scale = graph['497'].inputs[encoderKey];
      assert.deepEqual(graph['565'].inputs[enhancerKey], scale);
      const load = graph[scale[0]].inputs.image[0];
      assert.equal(graph[load].inputs.image, comfy.uploadedNames[index]);
      return { position: index + 1, url, sha256: sha256(files[comfy.uploadedInputs[index]]), encoderKey, enhancerKey, loadImageNode: load };
    });
    workflows.push({ endpoint: '/api/qwen-image21', prompt: body.prompt, slots });
    await route.fulfill({ status: 400, json: { error: '验收拦截，未提交到 ComfyUI。' } });
  });
  try {
    const ids = await page.evaluate(({ letters, paths }) => {
      const target = addCanvasImageGeneratorNode({ x: 0, y: 0 }, { focus: false });
      const sources = Object.fromEntries([...letters, 'F'].map((name, index) => {
        const source = addCanvasImage(paths[name], `${name} 测试素材`, { x: -880, y: 360 * index });
        source.dataset.assetId = `qa-position-${name}`;
        syncCanvasNodeModel(source);
        return [name, source.dataset.id];
      }));
      for (const name of letters) CanvasReferenceBridge.add({ targetNodeId: target.dataset.id, sourceNodeId: sources[name] });
      Object.assign(canvasState, { x: 560, y: 72, scale: 1 });
      applyCanvasTransformNow();
      selectCanvasNode(target);
      Object.defineProperty(crypto, 'randomUUID', { configurable: true, value: undefined });
      return { target: target.dataset.id, sources };
    }, { letters, paths: Object.fromEntries([...letters, 'F'].map(name => [name, url(name)])) });
    const node = page.locator(`.canvas-node[data-id="${ids.target}"]`);
    const editor = node.getByRole('textbox', { name: '提示词', exact: true });
    const trigger = node.getByRole('button', { name: '@ 引用素材', exact: true });
    const picker = page.locator('.flora-reference-picker.is-prompt-mention:visible');
    const chips = editor.locator('.flora-prompt-mention-chip');
    const choose = async name => {
      await editor.press('End');
      await trigger.click();
      await picker.getByRole('button', { name: new RegExp(`${name} 测试素材`) }).click();
      await picker.waitFor({ state: 'hidden' });
    };
    await editor.fill('组合参考图 ');
    for (const name of ['E', 'B', 'A', 'E']) await choose(name);
    assert.deepEqual(await chips.allTextContents(), ['@图片5', '@图片2', '@图片1', '@图片5']);
    const assertPreviews = async names => assert.deepEqual(await chips.locator('img').evaluateAll(images => images.map(img => img.getAttribute('src'))), names.map(url));
    await assertPreviews(['E', 'B', 'A', 'E']);
    await page.screenshot({ path: path.join(output, '01-initial.png') });

    await trigger.click();
    const reorder = order => page.evaluate(({ ids, order }) => {
      const node = getCanvasNode(ids.target);
      for (const [index, name] of order.entries()) {
        const current = getCanvasIncomingReferenceMaterials(ids.target);
        const from = current.find(item => item.sourceNodeId === ids.sources[name]);
        if (from.key !== current[index].key) CanvasReferenceBridge.sort({ targetNodeId: ids.target, fromKey: from.key, toKey: current[index].key, placement: 'before' });
      }
    }, { ids, order });
    const beforeRequest = async () => page.evaluate(async id => {
      const node = getCanvasNode(id);
      const field = node.querySelector('.canvas-node-model');
      if (![...field.options].some(option => option.value === 'qa-position')) field.add(new Option('验收图片模型', 'qa-position'));
      field.value = 'qa-position';
      field.dataset.modelSelection = 'exact';
      delete field.dataset.catalogUnavailable;
      node.dataset.canvasModel = 'qa-position';
      return runCanvasImageEdit(node);
    }, ids.target);
    const initialSubmission = beforeRequest().then(result => ({ result }), error => ({ error }));
    const started = await Promise.race([firstRequest.then(() => null), initialSubmission]);
    assert.equal(started, null, JSON.stringify(started));
    assert.deepEqual(requests.at(-1).refs.map(ref => ref.url), ['A', 'B', 'E'].map(url));
    assert.match(requests.at(-1).prompt, /@图片3@图片2@图片1@图片3/);
    const move = async (from, to, after = false) => {
      const source = node.getByRole('button', { name: new RegExp(`图片\\d+：${from} 测试素材`) });
      const target = node.getByRole('button', { name: new RegExp(`图片\\d+：${to} 测试素材`) });
      await source.scrollIntoViewIfNeeded();
      await target.scrollIntoViewIfNeeded();
      const a = await source.boundingBox(), b = await target.boundingBox();
      await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
      await page.mouse.down();
      await page.mouse.move(b.x + b.width * (after ? .75 : .25), b.y + b.height / 2, { steps: 12 });
      await page.mouse.up();
    };
    await move('A', 'E', true);
    await move('E', 'B');
    await assertPreviews(['A', 'B', 'E', 'A']);
    assert.deepEqual(await chips.allTextContents(), ['@图片5', '@图片2', '@图片1', '@图片5']);
    const expectedOrder = ['E', 'B', 'C', 'D', 'A'];
    const cards = picker.locator('[data-reference-position]');
    assert.deepEqual(await cards.evaluateAll(nodes => nodes.map(card => card.textContent.match(/[A-F](?= 测试素材)/)?.[0])), expectedOrder);
    await page.screenshot({ path: path.join(output, '02-reordered-picker.png') });
    releaseFirstRequest();
    const initial = await initialSubmission;
    if (initial.error) throw initial.error;
    await picker.getByRole('searchbox').fill('A 测试素材');
    assert.deepEqual(await cards.evaluateAll(nodes => nodes.map(card => card.dataset.referencePosition)), ['5']);
    await picker.getByRole('button', { name: '关闭素材面板' }).click();
    await beforeRequest();
    assert.deepEqual(requests.at(-1).refs.map(ref => ref.url), ['E', 'B', 'A'].map(url));
    assert.deepEqual(requests.at(-1).refs.map(ref => ref.assetId), ['qa-position-E', 'qa-position-B', 'qa-position-A']);
    assert.match(requests.at(-1).prompt, /@图片3@图片2@图片1@图片3/);
    assert.deepEqual(requests[0].refs.map(ref => ref.url), ['A', 'B', 'E'].map(url));

    const saved = await page.evaluate(async () => {
      await saveCanvasBoardNow({ recordUndo: false });
      return serializeCanvasBoard();
    });
    const targetModel = saved.nodes.find(item => item.id === ids.target);
    assert.deepEqual(fixture.savedModels.get(ids.target).promptMentions, targetModel.promptMentions);
    assert.deepEqual(fixture.savedModels.get(ids.target).refOrder, targetModel.refOrder);
    const persisted = { ...saved, nodes: [...fixture.savedModels.values()], connections: [...fixture.savedConnections.values()] };
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.evaluate(async ({ board, target }) => {
      await AiOsModuleLoader.ensure(['canvas-runtime', 'canvas-node-generator', 'canvas-node-text']);
      const surface = document.createElement('div');
      surface.id = 'neonEngineSurface';
      surface.style.cssText = 'position:fixed;inset:0;z-index:2147483000;display:flex;flex-direction:column';
      const view = document.querySelector('#canvasView');
      surface.append(view);
      document.body.append(surface);
      view.hidden = false;
      view.classList.add('active');
      document.body.classList.add('canvas-surface-open');
      canvasState.activeBoardId = board.id;
      showCanvasEditor();
      restoreCanvasBoard(board);
      selectCanvasNode(getCanvasNode(target) || ensureCanvasNodeMounted(target));
    }, { board: persisted, target: ids.target });
    await chips.first().waitFor();
    await assertPreviews(['A', 'B', 'E', 'A']);
    await page.evaluate(({ target, sources }) => CanvasReferenceBridge.remove({ targetNodeId: target, sourceNodeId: sources.E }), ids);
    assert.match(await node.locator('.flora-prompt-mention-warning').innerText(), /@图片5.*失效/);
    const count = requests.length;
    assert.equal((await beforeRequest()).code, 'invalid_prompt_reference');
    assert.equal(requests.length, count);
    await page.screenshot({ path: path.join(output, '03-deleted-position.png') });
    await page.evaluate(({ target, sources }) => CanvasReferenceBridge.add({ targetNodeId: target, sourceNodeId: sources.F }), ids);
    await assertPreviews(['F', 'C', 'B', 'F']);
    await reorder(['F', 'C', 'D', 'A', 'B']);
    await beforeRequest();
    assert.deepEqual(requests.at(-1).refs.map(ref => ref.url), ['F', 'C', 'B'].map(url));
    const legacy = await page.evaluate(({ target, sources, original }) => {
      const node = getCanvasNode(target);
      const field = node.querySelector('.canvas-node-prompt');
      field.value = '旧画布保留 @图片1';
      setCanvasPromptMentions(node, [{ type: 'image', sourceNodeId: sources.B, sourcePort: 'output', url: original,
        label: '@图片1', offset: field.value.indexOf('@'), requiresConnection: true }]);
      FloraGeneratorComposer.sync(node);
      return getCanvasPromptImageRequest(node, undefined, getCanvasIncomingRefs(target).filter(ref => ['B', 'C'].some(name => sources[name] === ref.sourceNodeId)));
    }, { ...ids, original: url('B') });
    assert.equal(legacy.refs[0].url, url('B'));

    const comfyId = await page.evaluate(({ sources }) => {
      const node = addCanvasImageGeneratorNode({ x: 0, y: 0 }, { focus: false, engine: 'comfyui' });
      for (const name of ['E', 'B', 'C', 'D', 'A']) CanvasReferenceBridge.add({ targetNodeId: node.dataset.id, sourceNodeId: sources[name] });
      Object.assign(canvasState, { x: 560, y: 72, scale: 1 });
      applyCanvasTransformNow();
      selectCanvasNode(node);
      return node.dataset.id;
    }, ids);
    const comfyNode = page.locator(`.canvas-node[data-id="${comfyId}"]`);
    const comfyEditor = comfyNode.getByRole('textbox', { name: '提示词', exact: true });
    await comfyEditor.fill('组合参考图 ');
    for (const name of ['A', 'B', 'E']) {
      await comfyEditor.press('End');
      await comfyNode.getByRole('button', { name: '@ 引用素材', exact: true }).click();
      await picker.getByRole('button', { name: new RegExp(`${name} 测试素材`) }).click();
      await picker.waitFor({ state: 'hidden' });
    }
    await page.evaluate(id => runCanvasComfyNode(getCanvasNode(id)), comfyId);
    assert.equal(workflows.length, 1);
    assert.deepEqual(workflows[0].slots.map(slot => slot.url), ['E', 'B', 'C', 'D', 'A'].map(url));
    assert.match(workflows[0].prompt, /@图片5@图片2@图片1/);
    await page.screenshot({ path: path.join(output, '04-comfy.png') });
    assert.deepEqual(fixture.errors, []);
    fs.writeFileSync(path.join(output, 'requests.json'), JSON.stringify({ sourceIds: ids.sources, requests, workflows }, null, 2));
    console.log(JSON.stringify({ apiRequests: requests.length, comfyRequests: workflows.length, output }, null, 2));
  } finally { releaseFirstRequest(); await fixture.close(); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
