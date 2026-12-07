const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
process.env.AI_OS_TEST_URL ||= 'http://127.0.0.1:33200';
process.env.QA_RUNTIME_ROOT ||= path.join(root, '../AI-OS-Preview-Staging/video-hover-icon-centered-20261023-stage-r1/resources/app');
const { openFixture, writeJSON } = require('./dom-scaling-test-support.cjs');
const output = path.join(root, '.design/canvas-interaction-0404');
const originalAngleFile = process.env.BENDO_ANGLE_PROOF_FILE;
const image = (width, height, color = '#b74f28') =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="${color}"/></svg>`;
const paths = [
  ['/output/qa-angle-landscape.svg', 600, 350],
  ['/output/qa-angle-portrait.svg', 340, 620],
  originalAngleFile ? ['/output/qa-angle-square.png', 1248, 1248] : ['/output/qa-angle-square.svg', 500, 500],
];

async function main() {
  fs.mkdirSync(output, { recursive: true });
  const angleRequests = [];
  const fixture = await openFixture({ preparePage: async page => {
    if (originalAngleFile) {
      await page.route('**/output/qa-angle-square.png*', route => route.fulfill({
        contentType: 'image/png', path: originalAngleFile,
      }));
    }
    await page.route('**/output/qa-*.svg*', route => {
      const name = new URL(route.request().url()).pathname;
      const [, width, height] = paths.find(([file]) => file === name) || ['', 520, 300];
      return route.fulfill({ contentType: 'image/svg+xml', body: image(width, height) });
    });
    await page.route('**/api/image-thumbnails?*', async route => {
      const source = new URL(route.request().url()).searchParams.get('source');
      const [, width, height] = paths.find(([file]) => file === source) || ['', 520, 300];
      return route.fulfill({ json: { item: { thumbnailUrl: source + '?thumb=1', width, height } } });
    });
    await page.route('**/api/qwen-edit-angle', route => {
      angleRequests.push(route.request().postDataJSON());
      return route.fulfill({ json: { task_id: 'angle-test' } });
    });
    await page.route('**/api/upscale/status?id=angle-test', route => {
      const images = angleRequests.length === 1 ? paths.map(([url]) => url) : [paths[2][0]];
      return route.fulfill({ json: { status: 'success', images, progress: 100 } });
    });
  } });
  try {
    const { page } = fixture;
    page.setDefaultTimeout(8000);
    const workspace = page.locator('#infiniteCanvas');
    const nodeById = id => page.locator(`#canvasPlane [data-id="${id}"]`);
    const persistedBoard = async () => {
      await page.evaluate(() => saveCanvasBoardNow({ recordUndo: false }));
      return { id: 'dom-scaling-mock-board', title: '定向回归', nodes: [...fixture.savedModels.values()],
        connections: [...fixture.savedConnections.values()], viewport: { x: 0, y: 0, scale: 1 } };
    };
    const reopen = board => page.evaluate(board => {
      restoreCanvasBoard(board);
      canvasState.activeBoardPersisted = false;
      canvasState.isRestoring = false;
    }, board);
    const test = process.argv[2];
    const stats = {};
    if (!test || test === 'focus') {
      const id = await page.evaluate(async () => {
        await AiOsModuleLoader.ensure(['canvas-agent-ui']);
        return addCanvasImage('/output/qa-source.svg', '画布图片', { x: 205, y: 205 }).dataset.id;
      });
      const agent = page.locator('#canvasAgentToggle');
      await agent.click();
      const prompt = page.locator('#canvasAgentPrompt');
      await prompt.fill('文本复制\n下一行');
      await page.keyboard.press('Control+a');
      await page.keyboard.press('Control+c');
      await prompt.fill('');
      await page.keyboard.press('Control+v');
      assert.match(await prompt.textContent(), /文本复制/);
      await prompt.evaluate(input => {
        input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        document.execCommand('insertText', false, '中文组合');
        input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '中文组合' }));
      });
      assert.match(await prompt.textContent(), /中文组合/);
      await nodeById(id).click({ position: { x: 50, y: 80 } });
      stats.focusAfterNodeClick = await page.evaluate(() => document.activeElement.id);
      assert.notEqual(stats.focusAfterNodeClick, 'canvasAgentPrompt', '实际点击节点应交还键盘焦点');
      await page.keyboard.press('Control+c');
      await page.waitForFunction(() => canvasState.clipboard?.nodes.length === 1);
      await page.keyboard.press('Control+v');
      await page.waitForFunction(id => [...canvasState.selectedIds].some(selected => selected !== id), id);
      const single = await page.evaluate(id => {
        const source = getCanvasNodeModel(id);
        const copy = getCanvasNodeModel([...canvasState.selectedIds][0]);
        return { above: copy.zOrder > source.zOrder, freshId: copy.id !== source.id };
      }, id);
      assert.deepEqual(single, { above: true, freshId: true });
      await page.waitForFunction(id => {
        const copyId = [...canvasState.selectedIds][0];
        const clone = getCanvasNode(copyId), original = getCanvasNode(id);
        if (!clone || !original) return false;
        const a = clone.getBoundingClientRect(), b = original.getBoundingClientRect();
        const x = (Math.max(a.left, b.left) + Math.min(a.right, b.right)) / 2;
        const y = (Math.max(a.top, b.top) + Math.min(a.bottom, b.bottom)) / 2;
        return document.elementFromPoint(x, y)?.closest('.canvas-node')?.dataset.id === copyId;
      }, id);
      await prompt.focus();
      await workspace.click({ position: { x: 55, y: 550 } });
      stats.focusAfterBlankClick = await page.evaluate(() => document.activeElement.id);
      assert.notEqual(stats.focusAfterBlankClick, 'canvasAgentPrompt', '点击空白应交还键盘焦点');
      await page.screenshot({ path: path.join(output, 'focus.png') });
      await agent.click();
    }
    if (!test || test === 'layers') {
      const source = await page.evaluate(() => {
        const a = addCanvasText({ x: 140, y: 180 }, { text: '上层原节点', focus: false });
        const b = addCanvasText({ x: 150, y: 190 }, { text: '下层原节点', focus: false });
        const group = createCanvasNode('group');
        Object.assign(group.dataset, { x: '120', y: '160', width: '620', height: '450' });
        renderCanvasGroupNode(group, { title: '组与层级', memberIds: [a.dataset.id, b.dataset.id] });
        placeCanvasNode(group);
        canvasState.connections.push({ from: a.dataset.id, to: b.dataset.id, fromPort: 'output', toPort: 'input' });
        selectCanvasNode(group);
        return { ids: [group.dataset.id, a.dataset.id, b.dataset.id], a: a.dataset.id, b: b.dataset.id };
      });
      await page.keyboard.press('Control+c');
      await page.waitForFunction(() => canvasState.clipboard?.nodes.length === 3);
      await page.keyboard.press('Control+v');
      await page.waitForFunction(() => canvasState.selectedIds.size === 3);
      stats.layers = await page.evaluate(({ ids, a, b }) => {
        const original = ids.map(id => canvasVirtualStore.get(id));
        const pasted = [...canvasState.selectedIds].map(id => canvasVirtualStore.get(id));
        return {
          original: original.map(model => model.zOrder), pasted: pasted.map(model => model.zOrder), ids: pasted.map(model => model.id),
          originalOrder: Math.sign(original.find(model => model.id === a).zOrder - original.find(model => model.id === b).zOrder),
          pastedOrder: Math.sign(pasted.find(model => model.text === '上层原节点').zOrder - pasted.find(model => model.text === '下层原节点').zOrder),
          memberCount: pasted.find(model => model.kind === 'group').groupMembers.length,
          edges: canvasState.connections.filter(edge => pasted.some(model => model.id === edge.from) && pasted.some(model => model.id === edge.to)).length,
        };
      }, source);
      assert.ok(Math.min(...stats.layers.pasted) > Math.max(...stats.layers.original), JSON.stringify(stats.layers));
      assert.equal(stats.layers.originalOrder, stats.layers.pastedOrder);
      assert.equal(stats.layers.memberCount, 2);
      assert.equal(stats.layers.edges, 1);
      await page.screenshot({ path: path.join(output, 'layers.png') });
      const saved = await persistedBoard();
      assert.deepEqual(stats.layers.ids.map(id => saved.nodes.find(model => model.id === id).zOrder), stats.layers.pasted);
      await reopen(saved);
      const reopened = await page.evaluate(ids => ids.map(id => getCanvasNodeModel(id).zOrder), stats.layers.ids);
      assert.deepEqual(reopened, stats.layers.pasted);
      await reopen({ ...saved, id: 'qa-second-board', nodes: [], connections: [] });
      await workspace.click({ button: 'right', position: { x: 95, y: 250 } });
      await page.locator('#canvasContextMenu [data-canvas-action="paste"]').click();
      stats.crossBoard = await page.evaluate(() => ({
        nodes: [...canvasState.selectedIds].map(id => getCanvasNodeModel(id).kind),
        edges: canvasState.connections.length,
      }));
      assert.deepEqual(stats.crossBoard.nodes.sort(), ['group', 'text', 'text']);
      assert.equal(stats.crossBoard.edges, 1);
    }
    if (!test || test === 'angle') {
      const id = await page.evaluate(() => {
        const node = addCanvasImage('/output/qa-source.svg', '换角度来源', { x: 70, y: 125 });
        selectCanvasNode(node);
        return node.dataset.id;
      });
      await nodeById(id).locator('[data-flora-action="angle"]').click();
      await page.locator('[data-angle-submit]').click();
      await page.waitForFunction(() => canvasVirtualStore.values().filter(model => model.floraAngleResult
        && model.resultSrc?.startsWith('/output/qa-angle-')).length === 3);
      stats.angle = await page.evaluate(() => canvasVirtualStore.values().filter(model => model.floraAngleResult)
        .map(model => ({ url: model.resultSrc, width: model.width, height: model.height, history: model.generationHistory?.[0]?.actualSize })));
      for (const [url, width, height] of paths) {
        const displayed = stats.angle.find(result => result.url === url);
        assert.ok(Math.abs(displayed.width / displayed.height - width / height) < .006, JSON.stringify({ displayed, width, height }));
        assert.deepEqual(displayed.history, { width, height });
      }
      assert.equal(angleRequests.length, 1);
      await page.evaluate(async () => {
        clearCanvasSelection();
        const results = canvasVirtualStore.values().filter(model => model.floraAngleResult);
        await Promise.all(results.map(async model => {
          const node = ensureCanvasNodeMounted(model.id);
          const img = node.querySelector('.canvas-node-result img');
          await imageResources.showThumbnail(img);
        }));
        Object.assign(canvasState, { x: 280, y: 52, scale: 0.32 });
        applyCanvasTransformNow();
      });
      await page.waitForFunction(() => canvasVirtualStore.values().filter(model => model.floraAngleResult)
        .every(model => {
          const node = getCanvasNode(model.id);
          const img = node?.querySelector('.canvas-node-result img');
          if (!img) return canvasSceneTextureCache.get(model.resultSrc)?.state === 'ready';
          return img.complete && img.naturalWidth > 0 && !img.dataset.imageUpgradePending;
        }));
      await page.screenshot({ path: path.join(output, 'angle.png') });
      const saved = await persistedBoard();
      await reopen(saved);
      const restored = await page.evaluate(() => canvasVirtualStore.values().filter(model => model.floraAngleResult)
        .map(model => ({ url: model.resultSrc, width: model.width, height: model.height, history: model.generationHistory?.[0]?.actualSize })));
      assert.deepEqual(restored, stats.angle);
      await page.evaluate(id => selectCanvasNode(ensureCanvasNodeMounted(id)), id);
      await nodeById(id).locator('[data-flora-action="angle"]').click();
      await page.locator('[data-angle-submit]').click();
      await page.waitForFunction(url => canvasVirtualStore.values().filter(model => model.floraAngleResult && model.resultSrc === url).length === 2, paths[2][0]);
      stats.angleRepeat = await page.evaluate(url => canvasVirtualStore.values()
        .filter(model => model.floraAngleResult && model.resultSrc === url).map(model => model.width / model.height), paths[2][0]);
      assert.deepEqual(stats.angleRepeat, [1, 1]);
      assert.equal(angleRequests.length, 2);
    }
    if (!test || test === 'image') {
      const id = await page.evaluate(() => {
        const node = addCanvasImageGeneratorNode({ x: 175, y: 170 }, { focus: false });
        const src = '/output/qa-source.svg';
        const item = { id: 'qa-image-result', kind: 'image', src, savedUrl: src, name: '普通图片' };
        updateCanvasGenerationResult(node, item);
        FloraGenerationHistory.add(node, item);
        Object.assign(node.dataset, { width: '400', height: String(400 * 300 / 520) });
        applyCanvasNodeSize(node);
        syncCanvasNodeModel(node);
        clearCanvasSelection();
        return node.dataset.id;
      });
      await page.evaluate(() => resolveCanvasSceneTexture('/output/qa-source.svg'));
      await page.waitForFunction(() => canvasSceneTextureCache.get('/output/qa-source.svg')?.state === 'ready');
      await page.evaluate(id => canvasVirtualizer.ensureMounted(id, 'light'), id);
      const before = await page.evaluate(id => resolveNodeVisualGeometry(id).outerBounds, id);
      await page.evaluate(id => {
        window.qaImageFrames = [];
        function collect() {
          const node = canvasVirtualStore.getMounted(id);
          const panel = node?.querySelector('.canvas-light-visual,.canvas-media-handoff')
            || node?.querySelector('.flora-node-result-area img, .canvas-assets-body img');
          if (window.qaImageFrames.length < 35) {
            const box = panel?.getBoundingClientRect(), bounds = resolveNodeVisualGeometry(id).outerBounds;
            window.qaImageFrames.push({ level: node?.dataset.virtualLevel, width: box?.width, height: box?.height,
              ready: Boolean(panel && (panel.tagName === 'CANVAS' || panel.complete && panel.naturalWidth > 0)),
              expectedRatio: (bounds.right - bounds.left) / (bounds.bottom - bounds.top) });
          }
          if (window.qaImageFrames.length < 35) requestAnimationFrame(collect);
        }
        requestAnimationFrame(collect);
      }, id);
      await nodeById(id).click({ position: { x: 55, y: 85 } });
      await page.waitForFunction(() => window.qaImageFrames.length === 35);
      stats.image = await page.evaluate(() => window.qaImageFrames);
      const expected = (before.right - before.left) / (before.bottom - before.top);
      assert.ok(stats.image.every(frame => frame.ready && Math.abs(frame.width / frame.height - expected) < .02),
        JSON.stringify({ firstBadFrame: stats.image.find(frame => !frame.ready || Math.abs(frame.width / frame.height - expected) >= .02), before }));
      await page.evaluate(async id => {
        const node = getCanvasNode(id);
        const img = node.querySelector('.canvas-node-result img');
        await imageResources.showOriginal(img);
      }, id);
      await workspace.click({ position: { x: 40, y: 570 } });
      const after = await page.evaluate(id => resolveNodeVisualGeometry(id).outerBounds, id);
      assert.ok(Math.abs((after.right - after.left) / (after.bottom - after.top) - expected) < .02);
      await nodeById(id).click({ position: { x: 55, y: 85 } });
      await page.screenshot({ path: path.join(output, 'image.png') });
    }
    assert.deepEqual(fixture.errors, []);
    writeJSON(path.join(output, (test || 'all') + '.json'), { ...stats, angleRequests });
  } finally {
    await fixture.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
