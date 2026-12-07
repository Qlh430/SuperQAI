const assert = require('node:assert/strict');
const path = require('node:path');

process.env.AI_OS_TEST_URL ||= 'http://127.0.0.1:33200';
process.env.QA_RUNTIME_ROOT ||= path.resolve(__dirname, '../../AI-OS-Preview-Staging/video-hover-icon-centered-20261023-stage-r1/resources/app');
const { openFixture, writeJSON } = require('./dom-scaling-test-support.cjs');
const output = path.resolve(__dirname, '../.design/canvas-paste-zoom-0404');

async function main() {
  const fixture = await openFixture({ width: 1800, height: 1500 });
  const { page } = fixture;
  try {
    await page.evaluate(async () => {
      const source = __domScalingPNG;
      const original = { ...__domScalingSeeds[0], id: 'zoom-source', x: 90, y: 70,
        width: 400, height: 400, resultSrc: source, resultDownloadUrl: source, zOrder: 1,
        generationHistory: [{ id: 'zoom-image', kind: 'image', src: source }], currentGenerationId: 'zoom-image' };
      restoreCanvasBoard({ id: 'dom-scaling-mock-board', nodes: [original], connections: [],
        viewport: { x: 0, y: 0, scale: 0.61 } });
      canvasState.activeBoardPersisted = false;
      canvasState.isRestoring = false;
      await prepareCanvasClipboardPreviews([source]);
      const node = CanvasNodeRepresentation.hydrateNode(original.id);
      selectCanvasNode(node);
      await copyCanvasSceneSelection();
      for (let i = 0; i < 32; i++) pasteCanvasNodes({ preventDefault() {} });
      clearCanvasSelection();
    });
    await page.waitForTimeout(850);
    await page.evaluate(() => saveCanvasBoardNow({ recordUndo: false }));
    const before = await page.evaluate(() => {
      const snapshot = () => canvasVirtualStore.values()
        .map(({ id, x, y, width, height, rotation, zOrder, resultSrc }) => ({ id, x, y, width, height, rotation, zOrder, resultSrc }))
        .sort((a,b) => a.x - b.x);
      const rows = snapshot();
      const ids = new Set(rows.map(row => row.id));
      const changes = [];
      for (const method of ['mountAdapter', 'unmountAdapter', 'replaceAdapter']) {
        const original = canvasVirtualizer[method];
        canvasVirtualizer[method] = function (id, ...args) {
          if (ids.has(id)) changes.push({ id, method, scale: canvasState.scale, at: performance.now() });
          return original.call(this, id, ...args);
        };
      }
      window.zoomProbe = { snapshot, changes };
      return rows;
    });
    assert.equal(before.length, 33);
    assert.ok(before.slice(1).every((node, i) => node.x - before[i].x === 28 && node.y - before[i].y === 28));
    const label = process.argv[2] || 'after';
    await page.screenshot({ path: path.join(output, `${label}-61.png`) });
    await page.evaluate(id => {
      const rect = resolveNodeVisualGeometry(id).outerBounds;
      const world = { x: rect.left + 120, y: rect.top + 150 };
      let running = true;
      const frames = [];
      const capture = () => {
        if (!running) return;
        const layer = canvasSceneLayer;
        const applied = window.CanvasAppliedViewport;
        if (layer?.lastTransform && applied) {
          const x = world.x * applied.scale + applied.x;
          const y = world.y * applied.scale + applied.y;
          const hit = hitTestCanvasScene(x, y)?.id;
          const { x: drawX, y: drawY, scale } = layer.lastTransform;
          const px = Math.round((world.x * scale + drawX + layer.padding) * layer.devicePixelRatio);
          const py = Math.round((world.y * scale + drawY + layer.padding) * layer.devicePixelRatio);
          const pixel = Array.from(layer.context.getImageData(px, py, 1, 1).data);
          frames.push({ scale: applied.scale, x: applied.x, y: applied.y, hit, pixel });
        }
        requestAnimationFrame(capture);
      };
      zoomProbe.finish = () => { running = false; return frames; };
      requestAnimationFrame(capture);
    }, before.at(-1).id);
    const checkpoints = [];
    for (let round = 0; round < 10; round++) {
      for (const target of [1, 1.5, 0.61]) {
        await page.evaluate(target => {
          const viewport = document.querySelector('#infiniteCanvas');
          const rect = viewport.getBoundingClientRect();
          // The normal wheel handler applies the cursor-centered transform.
          const deltaY = -Math.log(target / canvasState.scale) / Math.log(CanvasViewRules.wheelZoomFactor(-1));
          viewport.dispatchEvent(new WheelEvent('wheel', { deltaY, clientX: rect.left + 790, clientY: rect.top + 710,
            bubbles: true, cancelable: true }));
        }, target);
        await page.waitForTimeout(260);
        checkpoints.push(await page.evaluate(() => ({
          scale: canvasState.scale, x: canvasState.x, y: canvasState.y, mounted: canvasVirtualStore.mountedIds().length,
        })));
        if (round === 0 && target !== 0.61) await page.screenshot({ path: path.join(output, `${label}-${target * 100}.png`) });
      }
    }
    const { after, changes, frames } = await page.evaluate(() => ({
      after: zoomProbe.snapshot(), changes: zoomProbe.changes, frames: zoomProbe.finish(),
    }));
    writeJSON(path.join(output, `${label}.json`), { before, after, checkpoints, changes, frames, errors: fixture.errors });
    assert.deepEqual(after, before, 'Zoom changed persisted node geometry or order');
    assert.ok(checkpoints.every((frame, i) => Math.abs(frame.scale - [1, 1.5, 0.61][i % 3]) < 0.01));
    assert.deepEqual(changes, [], 'Zoom replaced mounted representations in the overlapping image queue');
    assert.ok(frames.length >= 30 && frames.every(frame => frame.hit === before.at(-1).id && frame.pixel[0] > 180 && frame.pixel[3] === 255),
      'The same front image should fill the sample point on every zoom frame');
    assert.deepEqual(fixture.errors, []);
  } finally {
    await fixture.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
