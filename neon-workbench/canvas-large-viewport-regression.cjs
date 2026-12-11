const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
process.env.AI_OS_TEST_URL ||= "http://127.0.0.1:33200";
const { openFixture } = require("./dom-scaling-test-support.cjs");
const { buildCanvasScript } = require("./canvas-script-build.cjs");
const vm = require("node:vm");

const evidence = path.resolve(__dirname, "../.design/canvas-large-viewport-20261211");
const board = { id: "qa-large-viewport", title: "大型视口隔离验收", revision: 1, viewport: { x: 80, y: 80, scale: 0.07 } };
const sourceDir = path.join(__dirname, "design-sources");
const hostDir = path.join(__dirname, "../host-sources/app");
const sceneContext = { CanvasVirtualizationRules: require("../host-sources/app/canvas-virtualization-rules") };
vm.runInNewContext(fs.readFileSync(path.join(sourceDir, "canvas-scene-rules.js"), "utf8"), sceneContext);
const { selectVisibleSprites } = sceneContext.CanvasSceneRules;
const png = fs.readFileSync(path.join(__dirname, "test-fixtures/provider-reference.png"));
const regions = [[0, 0], [0, -23500], [-24800, 0], [0, 23500]];
const starts = regions.map((_, index) => `${index}-0`);
const nodes = regions.flatMap(([x, y], region) => Array.from({ length: region === 0 ? 112 : 56 }, (_, index) => {
  const id = `${region}-${index}`;
  const resultSrc = `/output/qa-large-${region}.png`;
  return {
    id, kind: index === 1 ? "video-output" : "image", x: x + index % 12 * 580, y: y + Math.floor(index / 12) * 560,
    width: 400, height: 400, zOrder: region * 120 + index + 1, nodeTitle: `区域 ${region} 节点 ${index}`,
    resultSrc, assetId: `qa-source-${region}`, generationHistory: [{ id: `history-${id}`, kind: "image", src: resultSrc }],
    ...(index === 1 ? { videoHistory: [{ id: `video-${id}`, src: "/output/qa-video.mp4" }], videoActiveId: `video-${id}` } : {}),
  };
}));
const edges = regions.flatMap((_, r) => Array.from({ length: 12 }, (_, i) => ({
  id: `edge-${r}-${i}`, from: `${r}-${i}`, to: `${r}-${i + 1}`, fromPort: "output", toPort: "input",
})));
const sourceOverlay = process.argv.includes("--source");
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function main() {
  fs.mkdirSync(evidence, { recursive: true });
  process.env.QA_RUNTIME_ROOT ||= path.resolve(__dirname, "../../AI-OS-Preview-Staging/video-hover-icon-centered-20261023-stage-r1/resources/app");
  const models = new Map(nodes.map(node => [node.id, structuredClone(node)]));
  const connections = new Map(edges.map(edge => [edge.id, structuredClone(edge)]));
  const pages = [];
  let revision = board.revision;
  const fixture = await openFixture({ width: 1440, height: 960, async preparePage(page) {
    if (sourceOverlay) {
      for (const file of ["canvas-paged-store.js", "canvas-viewport-data-source.js", "canvas-virtualizer.js", "canvas-representation-host.js", "canvas-scene-layer.js", "script.js"]) {
        await page.route(`**/${file}*`, route => route.fulfill({
          contentType: "text/javascript", body: file === "script.js" ? buildCanvasScript(sourceDir)
            : fs.readFileSync(path.join(file.startsWith("canvas-v") && file !== "canvas-virtualizer.js" || file === "canvas-paged-store.js" ? hostDir : sourceDir, file)),
        }));
      }
    }
    await page.route("**/output/qa-large-*.png", route => route.fulfill({ contentType: "image/png", body: png }));
    await page.route("**/api/image-thumbnails?*", route => {
      const source = new URL(route.request().url()).searchParams.get("source");
      return route.fulfill({ json: { item: { thumbnailUrl: source, width: 400, height: 400 } } });
    });
    await page.route("**/api/canvas/boards/qa-large-viewport/**", async route => {
      const url = new URL(route.request().url());
      const action = url.pathname.split("/").at(-1);
      if (action === "meta") return route.fulfill({ json: { ...board, revision } });
      if (action === "node") {
        const id = url.searchParams.get("nodeId");
        return route.fulfill({ json: { node: models.get(id), connections: [...connections.values()].filter(edge => edge.from === id || edge.to === id), boardRevision: revision } });
      }
      if (action === "operations") {
        const operations = route.request().postDataJSON().operations || [];
        for (const { type, entityId, after } of operations) {
          if (type === "node.upsert") models.set(entityId, structuredClone(after));
          if (type === "connection.upsert") connections.set(entityId, structuredClone(after));
        }
        revision++;
        return route.fulfill({ json: { boardRevision: revision, results: operations.map(op => ({
          operationId: op.operationId, entityId: op.entityId, entityRevision: revision, status: "applied",
        })) } });
      }
      if (action !== "viewport") return route.fallback();
      const bounds = Object.fromEntries(["left", "right", "top", "bottom"].map(key => [key, Number(url.searchParams.get(key))]));
      const scale = Number(url.searchParams.get("scale"));
      const visible = [...models.values()].filter(node => node.x <= bounds.right && node.x + node.width >= bounds.left
        && node.y <= bounds.bottom && node.y + node.height >= bounds.top);
      const ids = new Set(visible.map(node => node.id));
      const nearbyEdges = [...connections.values()].filter(edge => ids.has(edge.from) || ids.has(edge.to));
      const pagedScene = selectVisibleSprites(visible.map(node => ({ ...node, previewSource: node.resultSrc })), { bounds, scale });
      const scene = visible.length > 80;
      pages.push({ ...bounds, count: visible.length, scale, scene, at: Date.now() });
      await delay(125);
      return route.fulfill({ json: {
        engineVersion: "canvas-visual-fidelity-v2", mode: scene ? "scene" : "detail",
        boardRevision: revision, candidateCount: visible.length, truncated: false,
        nodes: scene ? [] : visible, connections: scene ? [] : nearbyEdges,
        ...(scene ? { ...pagedScene, visualConnections: nearbyEdges.map(edge => {
          const a = models.get(edge.from), b = models.get(edge.to);
          return { fromX: a.x + a.width, fromY: a.y + a.height / 2, toX: b.x, toY: b.y + b.height / 2 };
        }) } : {}),
      } }).catch(() => {});
    });
  } });
  const { page } = fixture;
  const snapshot = () => page.evaluate(() => {
    const diag = __domScalingSnapshot();
    const visualIds = canvasSceneLayer?.hitRegions.map(region => region.id) || [];
    return {
      ...diag, visualIds: [...new Set([...visualIds, ...canvasVirtualStore.mountedIds()])],
      paging: { ...canvasViewportDataSource.metrics }, completed: canvasPagedStore.isViewportComplete(canvasVirtualizer.getRects().mountRect, canvasState.scale),
      failures: canvasVirtualizer.failedOperations, textures: [...canvasSceneTextureCache.values()].filter(item => item.state === "ready").length,
    };
  });
  try {
    const begin = Date.now();
    await page.evaluate(async ({ board, origins, nodes, edges }) => {
      window.qaCamera = (region, scale) => {
        const [x, y] = origins[region];
        Object.assign(canvasState, { x: 80 - x * scale, y: 80 - y * scale, scale });
        markCanvasViewportInteraction();
        applyCanvasTransformNow();
        canvasVirtualizer.schedule();
      };
      window.qaOpen = () => openCanvasBoardFromHistory(board);
      window.qaExpected = { nodes, edges };
      if (!await qaOpen()) throw Error("打开隔离大型画布失败");
    }, { board, origins: regions, nodes, edges });
    await page.waitForFunction(() => canvasPagedStore.isViewportComplete(canvasVirtualizer.getRects().mountRect));
    const first = await snapshot();
    assert.ok(first.visualIds.includes(starts[0]));
    assert.ok(first.scene.spriteCount >= 112);
    const firstSceneMs = Date.now() - begin;
    await page.waitForFunction(() => [...canvasSceneTextureCache.values()].some(item => item.state === "ready"));

    const burst = await page.evaluate(async () => {
      const { mountRect, viewport } = canvasVirtualizer.getRects();
      canvasViewportDataSource.lastFulfilled = null;
      const before = { ...canvasViewportDataSource.metrics };
      const size = { ...mountRect, scale: viewport.scale };
      const first = requestCanvasViewportPage(size);
      const repeat = Array.from({ length: 20 }, () => requestCanvasViewportPage(size));
      canvasVirtualizer.schedule();
      await Promise.all([first, ...repeat]);
      return { starts: canvasViewportDataSource.metrics.requests - before.requests,
        reused: canvasViewportDataSource.metrics.reused - before.reused,
        installed: canvasViewportDataSource.metrics.installed - before.installed };
    });
    assert.deepEqual(burst, { starts: 1, reused: 20, installed: 1 });

    await page.evaluate(async ids => {
      for (const id of ids) {
        canvasPagedStore.upsert(await loadCanvasSceneNode(id));
        const node = ensureCanvasNodeMounted(id);
        if (!node) throw Error(`无法挂载模拟任务节点 ${id}`);
        node.dataset.imageJobState = "running";
        node.dataset.canvasGenerating = "true";
        canvasVirtualizer.pin(id);
      }
      await saveCanvasBoardNow();
    }, ["0-0", "0-2"]);
    await page.evaluate(() => {
      canvasState.selectedIds.add("0-0");
      canvasVirtualizer.schedule();
    });
    const beforeMotion = structuredClone([...models.values()]);
    const pans = [];
    for (const region of [1, 2, 3, 0]) {
      await page.evaluate(region => qaCamera(region, 0.06), region);
      await page.waitForFunction(id => !canvasDetailTimer && canvasPagedStore.isViewportComplete(canvasVirtualizer.getRects().mountRect)
        && (canvasSceneLayer?.hitRegions.some(item => item.id === id) || canvasVirtualStore.getMounted(id)), starts[region]);
      const data = await snapshot();
      assert.ok(data.visualIds.includes(starts[region]));
      assert.deepEqual(await page.evaluate(() => ["0-0", "0-2"].map(id => canvasVirtualStore.getMounted(id)?.dataset.imageJobState)), ["running", "running"]);
      assert.equal(await page.evaluate(() => canvasState.selectedIds.has("0-0")), true);
      pans.push({ region, ...data });
    }
    const zooms = [];
    for (const scale of [0.06, 0.07, 0.15, 0.30, 0.65, 1]) {
      await page.evaluate(scale => qaCamera(0, scale), scale);
      await page.waitForFunction(() => !canvasDetailTimer && canvasPagedStore.isViewportComplete(canvasVirtualizer.getRects().mountRect, canvasState.scale));
      const data = await snapshot();
      assert.ok(data.visualIds.includes(starts[0]));
      zooms.push({ scale, scene: data.scene?.spriteCount, light: data.light, full: data.full, textures: data.textures, completed: data.completed });
      if (scale === 0.07) await page.screenshot({ path: path.join(evidence, "large-canvas-7-percent.png") });
    }
    // Read-only viewport movement must leave persisted data intact.
    assert.deepEqual([...models.values()], beforeMotion);
    assert.deepEqual([...connections.values()], edges);
    await page.evaluate(async () => {
      for (const id of ["0-0", "0-2"]) {
        const node = canvasVirtualStore.getMounted(id);
        delete node.dataset.imageJobState;
        delete node.dataset.canvasGenerating;
        canvasVirtualizer.unpin(id);
      }
      await saveCanvasBoardNow();
      if (!await qaOpen()) throw Error("重开隔离画布失败");
    });
    await page.waitForFunction(() => canvasPagedStore.isViewportComplete(canvasVirtualizer.getRects().mountRect));
    for (const [index, expected] of nodes.entries()) {
      const actual = models.get(expected.id);
      for (const key of ["id", "x", "y", "width", "height", "zOrder", "assetId", "generationHistory", "videoHistory"]) {
        assert.deepEqual(actual[key], expected[key], `${index} ${key}`);
      }
    }
    assert.deepEqual([...connections.values()], edges);
    assert.deepEqual(fixture.errors, []);
    const final = await snapshot();
    assert.equal(final.paging.aborted, 0);
    assert.ok(zooms.some(item => item.light > 0));
    assert.ok(zooms.every(item => item.textures > 0));
    const result = { nodes: nodes.length, firstSceneMs, first, burst, pans, zooms, final, viewportRequests: pages, pageErrors: fixture.errors };
    fs.writeFileSync(path.join(evidence, "browser-report.json"), JSON.stringify(result, null, 2));
    console.log(JSON.stringify({ nodes: nodes.length, firstSceneMs, burst, zooms, viewports: pages.length, paging: final.paging, errors: fixture.errors }, null, 2));
  } finally {
    await fixture.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
