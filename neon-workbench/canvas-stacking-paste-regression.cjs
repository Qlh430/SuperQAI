const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
process.env.AI_OS_TEST_URL ||= 'http://127.0.0.1:33200';
process.env.QA_RUNTIME_ROOT ||= path.join(root, '../AI-OS-Preview-Staging/video-hover-icon-centered-20261023-stage-r1/resources/app');
const { openFixture, writeJSON } = require('./dom-scaling-test-support.cjs');
const out = path.join(root, '.design/canvas-stacking-paste-0404');
const source = '/output/qa-paste-visual.svg';
const thumbnail = '/output/qa-paste-visual.svg?thumbnail=1';
const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="300"><rect width="480" height="300" fill="#8543cc"/><path d="M0 220L480 90V300H0Z" fill="#d4ae41"/></svg>';

async function main() {
  fs.mkdirSync(out, { recursive: true });
  const mode = process.argv[2];
  const group = mode === 'group';
  const batch = mode === 'batch';
  const media = (format, input, args = []) => execFileSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', input,
    '-t', '1', ...args, '-f', format, 'pipe:1',
  ]);
  const video = group && media('mp4', 'color=purple:s=96x64:r=12',
    ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', 'frag_keyframe+empty_moov']);
  const audio = group && media('wav', 'sine=frequency=440');
  const fixture = await openFixture({ preparePage: async page => {
    if (process.env.SOURCE_OVERLAY === '1') {
      await page.route('**/image-resource-manager.js*', route => route.fulfill({
        contentType: 'application/javascript',
        body: fs.readFileSync(path.join(root, 'host-sources/app/image-resource-manager.js')),
      }));
    }
    await page.route('**/api/image-thumbnails?*', route => route.fulfill({ json: { item: { thumbnailUrl: thumbnail, width: 480, height: 300 } } }));
    await page.route('**/output/qa-paste-visual.svg*', async route => {
      await new Promise(resolve => setTimeout(resolve, 260));
      await route.fulfill({ contentType: 'image/svg+xml', headers: { 'cache-control': 'no-store' }, body: svg });
    });
    if (group) {
      await page.route('**/output/qa-paste-video.mp4*', route => route.fulfill({ contentType: 'video/mp4', body: video }));
      await page.route('**/output/qa-paste-audio.wav*', route => route.fulfill({ contentType: 'audio/wav', body: audio }));
    }
  } });
  try {
    const { page } = fixture;
    const phase = process.argv[3] || 'after';
    const trace = {};
    const viewport = page.locator('#infiniteCanvas');
    const click = (x, y) => viewport.click({ position: { x, y } });
    const durable = ids => page.evaluate(ids => ids.map(id => getCanvasNodeModel(id)?.zOrder), ids);
    const save = () => page.evaluate(() => saveCanvasBoardNow({ recordUndo: false }));
    if (mode === 'stack') {
      const ids = await page.evaluate(() => {
        const result = Array.from({ length: 3 }, (_, index) => {
          const node = addCanvasNote({ x: 140 + index * 95, y: 120 + index * 45 }, {
            text: ['A', 'B', 'C'][index], color: ['yellow', 'pink', 'green'][index], focus: false,
          });
          return node.dataset.id;
        });
        clearCanvasSelection();
        return result;
      });
      await save();
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      trace.before = await durable(ids);
      trace.steps = [];
      const clickNote = async id => {
        const point = await viewport.evaluate((el, id) => {
          const view = el.getBoundingClientRect();
          const node = canvasVirtualStore.getMounted(id);
          const surface = node?.querySelector('.flora-node-content, .canvas-light-visual') || node;
          const rect = surface?.getBoundingClientRect();
          if (!rect) return null;
          for (let y = rect.top + 9; y < rect.bottom - 6; y += 10) {
            for (let x = rect.left + 9; x < rect.right - 6; x += 10) {
              const target = document.elementFromPoint(x, y);
              const pointer = getCanvasViewportPoint(el, { clientX: x, clientY: y });
              const hit = target?.closest('.canvas-node, .canvas-light-node')?.dataset.id || hitTestCanvasScene(pointer.x, pointer.y)?.id;
              if (hit === id) return [x - view.left, y - view.top];
            }
          }
          return null;
        }, id);
        assert.ok(point, '每张卡片都有可点击的露出区域');
        await click(...point);
        await page.waitForFunction(id => canvasState.selectedIds.has(id), id, { timeout: 3500 });
      };
      for (const [index, id] of ids.entries()) {
        await clickNote(id);
        const onClick = await durable(ids);
        await click(950, 630);
        const onBlank = await durable(ids);
        const display = await page.evaluate(ids => ids.map(id => {
          const node = canvasVirtualStore.getMounted(id);
          return node ? Number(getComputedStyle(node).zIndex) : -1;
        }), ids);
        trace.steps.push({ clicked: index, onClick, onBlank, display });
      }
      writeJSON(path.join(out, `${phase}-stack.json`), trace);
      for (const { clicked, onClick, onBlank, display } of trace.steps) {
        assert.ok(onClick[clicked] > Math.max(...onClick.filter((_, i) => i !== clicked)), JSON.stringify(trace));
        assert.deepEqual(onBlank, onClick);
        assert.ok(display[clicked] > Math.max(...display.filter((_, i) => i !== clicked)), '取消选中后对应节点仍在显示层最上方');
      }
      await save();
      const saved = [...fixture.savedModels.values()];
      assert.deepEqual(ids.map(id => saved.find(item => item.id === id)?.zOrder), trace.steps[2].onBlank);
      const stagedBeforeClick = fixture.requests.flatMap(request => request.nodeUpsertIds).length;
      const top = page.locator(`#canvasPlane > [data-id="${ids[2]}"]`);
      await top.click({ position: { x: 250, y: 220 } });
      await click(950, 800);
      await save();
      assert.equal(fixture.requests.flatMap(request => request.nodeUpsertIds).length, stagedBeforeClick, '重复点最上层不提交节点写入');
      await page.evaluate(({ nodes }) => {
        restoreCanvasBoard({ id: 'dom-scaling-mock-board', nodes, connections: [], viewport: { x: 0, y: 0, scale: 1 } });
        canvasState.activeBoardPersisted = false;
      }, { nodes: saved });
      assert.deepEqual(await durable(ids), trace.steps[2].onBlank);
      await page.evaluate(() => {
        canvasRepresentation.tasks.clear();
        Object.assign(canvasState, { x: -2000, y: -2000, scale: 0.25 });
        applyCanvasTransformNow();
        canvasVirtualizer.schedule();
      });
      await page.waitForFunction(ids => ids.every(id => !canvasVirtualStore.getMounted(id)), ids, { timeout: 5000 });
      await page.evaluate(() => {
        Object.assign(canvasState, { x: 80, y: 60, scale: 1 });
        applyCanvasTransformNow();
        canvasVirtualizer.schedule();
      });
      await page.waitForFunction(ids => ids.every(id => canvasVirtualStore.getMounted(id)), ids, { timeout: 5000 });
      assert.deepEqual(await durable(ids), trace.steps[2].onBlank);
      await page.screenshot({ path: path.join(out, 'stack.png') });
      let release;
      let arrived;
      const waiting = new Promise(resolve => { arrived = resolve; });
      const hold = new Promise(resolve => { release = resolve; });
      let held = false;
      await page.route('**/operations', async route => {
        const operations = route.request().postDataJSON()?.operations || [];
        if (!held && operations.some(operation => operation.type === 'node.upsert' && operation.entityId === ids[0])) {
          held = true;
          arrived(operations);
          await hold;
        }
        await route.fallback();
      });
      await clickNote(ids[0]);
      await page.evaluate(() => { void saveCanvasBoardNow({ recordUndo: false }); });
      try {
        const earlier = await Promise.race([waiting, new Promise((_, reject) =>
          setTimeout(() => reject(new Error('没有捕获到第一次层级保存')), 4000))]);
        await clickNote(ids[1]);
        await clickNote(ids[0]);
        trace.race = { firstOrder: earlier.find(operation => operation.entityId === ids[0]).after.zOrder, latest: await durable(ids) };
      } finally {
        release();
      }
      await save();
      assert.ok(trace.race.latest[0] > trace.race.firstOrder);
      assert.equal(fixture.savedModels.get(ids[0]).zOrder, trace.race.latest[0]);
      assert.equal(fixture.savedModels.get(ids[1]).zOrder, trace.race.latest[1]);
      writeJSON(path.join(out, `${phase}-stack.json`), trace);
    } else {
      const ids = await page.evaluate(async ({ source, group }) => {
        const node = addCanvasImageGeneratorNode({ x: 180, y: 150 }, { focus: false });
        const item = { id: 'qa-paste-history', kind: 'image', src: source, savedUrl: source,
          name: '测试图', assetId: 'qa-paste-asset', actualSize: { width: 480, height: 300 } };
        updateCanvasGenerationResult(node, item);
        FloraGenerationHistory.add(node, item);
        syncCanvasNodeModel(node);
        let selected = node;
        if (group) {
          await AiOsModuleLoader.ensure(['canvas-node-video', 'canvas-node-audio']);
          const note = addCanvasText({ x: 600, y: 180 }, { text: '组内正文', focus: false });
          const video = addCanvasVideoNode({ x: 180, y: 580 }, { src: '/output/qa-paste-video.mp4', name: '短视频', mimeType: 'video/mp4', assetId: 'qa-paste-video' });
          video.dataset.videoPoster = source;
          const audio = addCanvasAudioNode({ x: 600, y: 580 }, { src: '/output/qa-paste-audio.wav', name: '音频', mimeType: 'audio/wav', assetId: 'qa-paste-audio' });
          const frame = createCanvasNode('group');
          Object.assign(frame.dataset, { x: '150', y: '130', width: '880', height: '880' });
          renderCanvasGroupNode(frame, { title: '组', memberIds: [node, note, video, audio].map(member => member.dataset.id) });
          placeCanvasNode(frame);
          canvasState.connections.push({ from: note.dataset.id, to: node.dataset.id, fromPort: 'output', toPort: 'input' });
          selected = frame;
        }
        selectCanvasNode(selected);
        return [...canvasVirtualStore.values()].map(model => model.id);
      }, { source, group });
      await page.evaluate(source => resolveCanvasSceneTexture(source), source);
      await page.waitForFunction(source => canvasSceneTextureCache.get(source)?.state === 'ready'
        || document.querySelector('#canvasPlane .canvas-node-result img')?.naturalWidth > 0, source, { timeout: 6000 });
      await page.keyboard.press('Control+c');
      const count = group ? 5 : batch ? 121 : 1;
      await page.waitForFunction(group => canvasState.clipboard?.nodes.length === (group ? 5 : 1), group);
      await page.evaluate(({ ids, source, batch, count }) => {
        // Retain the source already on screen, and test a cold preview lookup for its copy.
        imageResources.thumbnailCache.delete(source);
        canvasSceneTextureCache.delete(source);
        const model = canvasState.clipboard.nodes.find(node => node.kind === 'image');
        model.height = 400; // Simulate an older clipboard with an outdated square envelope.
        if (batch) canvasState.clipboard.nodes = Array.from({ length: count }, (_, index) => ({
          ...model, id: `batch-source-${index}`, x: model.x + index % 3 * 30, y: model.y + index % 3 * 30,
        }));
        window.qaPasteFrames = [];
        let seen = 0;
        function collect() {
          const model = canvasVirtualStore.values().find(item => !ids.includes(item.id) && item.kind === 'image');
          if (model) {
            const node = canvasVirtualStore.getMounted(model.id);
            const img = node?.querySelector('.canvas-node-result img');
            const handoff = node?.querySelector('.canvas-media-handoff');
            const raster = node?.querySelector('.canvas-light-visual');
            if (node || canvasSceneTextureCache.get(source)?.state === 'ready') {
              const ready = Boolean((img?.complete && img.naturalWidth) || handoff || raster && canvasSceneTextureCache.get(source)?.state === 'ready'
                || !node && canvasSceneTextureCache.get(source)?.state === 'ready');
              window.qaPasteFrames.push({ ready, width: model.width, height: model.height, level: node?.dataset.virtualLevel || 'scene' });
              seen++;
            }
          }
          if (seen < 24) requestAnimationFrame(collect);
        }
        requestAnimationFrame(collect);
      }, { ids, source, batch, count });
      await page.keyboard.press('Control+v');
      await page.waitForFunction(() => window.qaPasteFrames.length === 24, null, { timeout: 8000 });
      trace.frames = await page.evaluate(() => window.qaPasteFrames);
      trace.payload = await page.evaluate(ids => canvasVirtualStore.values().filter(model => !ids.includes(model.id))
        .map(({ kind, generationHistory, assetId, groupMembers, videoPoster }) => ({ kind, generationHistory, assetId, groupMembers, videoPoster })), ids);
      writeJSON(path.join(out, `${phase}-${mode || 'single'}.json`), trace);
      assert.ok(trace.frames.every(frame => frame.ready && Math.abs(frame.width / frame.height - 1.6) < .02), JSON.stringify(trace.frames.slice(0, 8)));
      assert.equal(trace.payload.find(model => model.kind === 'image').generationHistory[0].assetId, 'qa-paste-asset');
      if (group) {
        assert.equal(trace.payload.find(model => model.kind === 'group').groupMembers.length, 4);
        assert.equal(trace.payload.find(model => model.kind === 'video').assetId, 'qa-paste-video');
        assert.equal(trace.payload.find(model => model.kind === 'video').videoPoster, source);
        assert.equal(trace.payload.find(model => model.kind === 'audio').assetId, 'qa-paste-audio');
        const children = await page.evaluate(ids => {
          const copied = new Set(canvasVirtualStore.values().filter(node => !ids.includes(node.id)).map(node => node.id));
          return canvasState.connections.filter(edge => copied.has(edge.from) && copied.has(edge.to)).length;
        }, ids);
        assert.equal(children, 1);
      }
      const copyIds = await page.evaluate(ids => canvasVirtualStore.values().filter(model => !ids.includes(model.id)).map(model => model.id), ids);
      await page.keyboard.press('Control+z');
      await page.waitForFunction(ids => ids.every(id => !getCanvasNodeModel(id)), copyIds);
      await page.keyboard.press('Control+Shift+z');
      await page.waitForFunction(ids => ids.every(id => getCanvasNodeModel(id)), copyIds);
      await save();
      assert.equal([...fixture.savedModels.values()].filter(model => !ids.includes(model.id)).length, count);
      await page.screenshot({ path: path.join(out, `${mode || 'single'}.png`) });
      await page.keyboard.press('Control+v');
      await page.waitForFunction(({ ids, count }) =>
        canvasVirtualStore.values().filter(model => !ids.includes(model.id)).length === count * 2, { ids, count });
      const repeated = await page.evaluate(copyIds => [...canvasState.selectedIds].every(id => !copyIds.includes(id)), copyIds);
      assert.equal(repeated, true);
    }
    assert.deepEqual(fixture.errors, []);
  } finally {
    await fixture.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
