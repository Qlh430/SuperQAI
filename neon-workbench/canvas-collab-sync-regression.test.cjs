"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { createRequire } = require("node:module");

const root = path.resolve(__dirname, "..");

function loadCjsFromDesignSources(relativePath, overrides = {}) {
  const filePath = path.join(root, relativePath);
  const code = fs.readFileSync(filePath, "utf8");
  const mod = { exports: {} };
  const localRequire = createRequire(filePath);
  const customRequire = (specifier) => {
    if (Object.hasOwn(overrides, specifier)) return overrides[specifier];
    return localRequire(specifier);
  };
  const fn = vm.runInThisContext(`(function(exports, require, module, __filename, __dirname) {\n${code}\n})`, { filename: filePath });
  fn(mod.exports, customRequire, mod, filePath, path.dirname(filePath));
  return mod.exports;
}

function makeHttpHarness(tmpDir) {
  const workerSrc = path.join(root, "neon-workbench/design-sources/canvas-db-worker.js");
  // Copy worker + sibling CommonJS deps into a temp dir without "type":"module" package.json so worker_threads runs cleanly
  const runtimeDir = path.join(tmpDir, "app");
  fs.mkdirSync(runtimeDir, { recursive: true });
  const copyMap = [
    ["neon-workbench/design-sources/canvas-db-worker.js", "canvas-db-worker.js"],
    ["neon-workbench/design-sources/canvas-scene-rules.js", "canvas-scene-rules.js"],
    ["neon-workbench/design-sources/canvas-storage-http-api.js", "canvas-storage-http-api.js"],
    ["neon-workbench/design-sources/resource-access.js", "resource-access.js"],
    ["host-sources/app/canvas-repository.js", "canvas-repository.js"],
    ["host-sources/app/canvas-query-service.js", "canvas-query-service.js"],
    ["host-sources/app/canvas-command-service.js", "canvas-command-service.js"],
    ["host-sources/app/canvas-node-preview-rules.js", "canvas-node-preview-rules.js"],
  ];
  for (const [src, dst] of copyMap) {
    fs.copyFileSync(path.join(root, src), path.join(runtimeDir, dst));
  }
  // Copy remaining shared canvas-*.js helper modules from active dev runtime (read-only copy)
  const devApp = path.join(root, "AI-OS-Portable-1.0.5-win-x64/.ai-runtime/versions/dev-preview-3.0.6-1793671220886-60d3f3cc/resources/app");
  for (const extra of [
    "canvas-schema.js",
    "canvas-spatial-rules.js",
    "canvas-engine-contract.js",
    "canvas-virtualization-rules.js",
    "canvas-media-references.js",
    "canvas-node-tag-rules.js",
    "canvas-media-lifecycle.js",
    "auth-crypto.js",
    "project-share-access.js",
  ]) {
    fs.copyFileSync(path.join(devApp, extra), path.join(runtimeDir, extra));
  }

  const { createCanvasRepository } = require(path.join(runtimeDir, "canvas-repository.js"));
  const { createCanvasQueryService } = require(path.join(runtimeDir, "canvas-query-service.js"));
  const { createCanvasCommandService } = require(path.join(runtimeDir, "canvas-command-service.js"));
  const { createCanvasStorageHttpApi } = require(path.join(runtimeDir, "canvas-storage-http-api.js"));

  const dbPath = path.join(tmpDir, "canvas.db");
  const repository = createCanvasRepository({ dbPath, workerPath: path.join(runtimeDir, "canvas-db-worker.js") });
  const queryService = createCanvasQueryService({ repository });
  const commandService = createCanvasCommandService({ repository });
  const broadcasts = [];
  const api = createCanvasStorageHttpApi({
    getCanvasStorage: () => ({ repository, queryService, commandService }),
    projectService: {
      ensureUnclassifiedProject: () => ({ id: "proj-default", name: "未分类" }),
      listProjects: () => [{ id: "proj-default", name: "未分类" }],
      requireReadableProject: () => {},
      requireOwnerProject: () => {},
      projectShareAccess: { getCanvasProjectAccess: () => null },
    },
    db: {
      listCanvasProjects: () => [],
      getResource: () => null,
      updateResource: () => ({}),
      getUserById: id => ({ id, displayName: id }),
      getCanvasProject: () => null,
    },
    resourceAccess: {
      assertRead: async (userId, resourceId) => ({
        resource: { id: resourceId, ownerUserId: "user-a" },
        permission: userId === "user-ro" ? "read" : "write",
        capabilities: { read: true, write: userId !== "user-ro", delete: userId === "user-a" },
      }),
      assertWrite: async (userId, resourceId) => {
        if (userId === "user-ro") throw Object.assign(new Error("forbidden"), { code: "forbidden", statusCode: 403 });
        return {
          resource: { id: resourceId, ownerUserId: "user-a" },
          permission: "write",
          capabilities: { read: true, write: true, delete: userId === "user-a" },
        };
      },
      deleteResource: async () => {},
    },
    ensureReferencedResource: async (_userId, info) => ({ id: `res-${info.refId}`, ownerUserId: "user-a", metadata: {} }),
    validateCanvasMediaReferences: async () => {},
    getCanvasCollabHub: () => ({
      broadcastPatch: (boardId, payload, clientId) => broadcasts.push({ boardId, payload, clientId }),
      broadcastBoardState: () => {},
    }),
    readJson: async (req) => req.body || {},
    sendJson: (res, status, data) => { res.status = status; res.data = data; },
    publicUser: u => ({ id: u.id, displayName: u.id }),
  });

  const invoke = async (method, url, userId, body = null) => {
    const req = { method, url, headers: { host: "127.0.0.1:3199" }, auth: { user: { id: userId } }, body };
    const res = { status: 0, data: null };
    const handled = await api.handle(req, res);
    assert.equal(handled, true, `expected route ${method} ${url} to be handled`);
    return res;
  };

  return { repository, invoke, broadcasts };
}

test("per-user viewport saves do not increment shared revision or broadcast collab patches", async t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bendo-collab-viewport-"));
  const harness = makeHttpHarness(tmpDir);
  t.after(async () => {
    await harness.repository.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  await harness.repository.ready();

  const created = await harness.invoke("POST", "/api/canvas/boards", "user-a", { id: "board-shared", title: "讨个吉" });
  assert.equal(created.status, 201);
  assert.equal(created.data.revision, 0);

  // User A, User B (editor), and User RO (read-only) all move their personal viewports
  const vpA = await harness.invoke("PUT", "/api/canvas/boards/board-shared/viewport", "user-a", { viewport: { x: -240, y: 120, scale: 0.42 } });
  const vpB = await harness.invoke("PUT", "/api/canvas/boards/board-shared/viewport", "user-b", { viewport: { x: 960, y: -480, scale: 1.25 } });
  const vpRo = await harness.invoke("PUT", "/api/canvas/boards/board-shared/viewport", "user-ro", { viewport: { x: 50, y: 80, scale: 0.15 } });
  assert.equal(vpA.status, 200);
  assert.equal(vpB.status, 200);
  assert.equal(vpRo.status, 200);

  // Legacy viewport-only board.patch must also NOT bump revision or broadcast
  const legacyPatch = await harness.invoke("POST", "/api/canvas/boards/board-shared/operations", "user-a", {
    baseRevision: 0,
    clientId: "client-a",
    operations: [{ operationId: "op-vp-1", type: "board.patch", entityId: "board-shared", after: { viewport: { x: -300, y: 100, scale: 0.5 } } }],
  });
  assert.equal(legacyPatch.status, 200);
  assert.equal(legacyPatch.data.boardRevision, 0);
  assert.equal(harness.broadcasts.length, 0, "viewport saves must never emit collab broadcastPatch");

  // Each user reads back their own personal viewport, and shared revision stays 0
  const metaA = await harness.invoke("GET", "/api/canvas/boards/board-shared/meta", "user-a");
  const metaB = await harness.invoke("GET", "/api/canvas/boards/board-shared/meta", "user-b");
  const metaRo = await harness.invoke("GET", "/api/canvas/boards/board-shared/meta", "user-ro");
  assert.equal(metaA.data.revision, 0);
  assert.deepEqual(metaA.data.viewport, { x: -300, y: 100, scale: 0.5 });
  assert.deepEqual(metaB.data.viewport, { x: 960, y: -480, scale: 1.25 });
  assert.deepEqual(metaRo.data.viewport, { x: 50, y: 80, scale: 0.15 });
});

test("GET /operations?sinceRevision incrementally catches up collaborator gaps without full reload", async t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bendo-collab-gap-"));
  const harness = makeHttpHarness(tmpDir);
  t.after(async () => {
    await harness.repository.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  await harness.repository.ready();

  await harness.invoke("POST", "/api/canvas/boards", "user-a", { id: "board-gap", title: "讨个吉" });

  // Apply 3 shared node edits (rev 0 -> 1 -> 2 -> 3)
  for (let i = 0; i < 3; i++) {
    const res = await harness.invoke("POST", "/api/canvas/boards/board-gap/operations", "user-a", {
      baseRevision: i,
      clientId: "client-a",
      operations: [{
        operationId: `op-node-${i}`,
        type: "node.upsert",
        entityId: `node-${i}`,
        before: { id: `node-${i}`, x: 0, y: 0 },
        after: { id: `node-${i}`, kind: "note", x: i * 100, y: 50, width: 240, height: 160, text: `note ${i}` },
      }],
    });
    assert.equal(res.status, 200);
    assert.equal(res.data.boardRevision, i + 1);
  }
  assert.equal(harness.broadcasts.length, 3);

  // User B missed rev 1, 2, 3 -> catches up incrementally from sinceRevision=0
  const caughtUp = await harness.invoke("GET", "/api/canvas/boards/board-gap/operations?sinceRevision=0&limit=200", "user-b");
  assert.equal(caughtUp.status, 200);
  assert.equal(caughtUp.data.fullRefreshRequired, false);
  assert.equal(caughtUp.data.boardRevision, 3);
  assert.equal(caughtUp.data.operations.length, 3);
  assert.deepEqual(caughtUp.data.operations.map(op => op.entityId), ["node-0", "node-1", "node-2"]);
  assert.equal(caughtUp.data.operations[0].before, undefined, "before payload must be stripped from collab catch-up");

  // User RO can also catch up incrementally
  const caughtRo = await harness.invoke("GET", "/api/canvas/boards/board-gap/operations?sinceRevision=2&limit=200", "user-ro");
  assert.equal(caughtRo.status, 200);
  assert.equal(caughtRo.data.operations.length, 1);
  assert.equal(caughtRo.data.operations[0].entityId, "node-2");

  // Gap larger than limit requests non-destructive full refresh
  const tooFar = await harness.invoke("GET", "/api/canvas/boards/board-gap/operations?sinceRevision=0&limit=2", "user-b");
  assert.equal(tooFar.status, 200);
  assert.equal(tooFar.data.fullRefreshRequired, true);
});

test("selectVisibleSprites balances centered left and right thumbnails on 500+ node boards", () => {
  const { selectVisibleSprites } = loadCjsFromDesignSources("neon-workbench/design-sources/canvas-scene-rules.js", {
    "./canvas-virtualization-rules": { getDefaultNodeSize: () => ({ width: 320, height: 240 }) },
  });
  const rows = [];
  // 237 left-side nodes (smaller, ~1570x1570 => 2.47M) and 217 right-side nodes (larger, ~1980x1980 => 3.93M)
  for (let i = 0; i < 237; i++) {
    const col = i % 15;
    const row = Math.floor(i / 15);
    rows.push({
      id: `left-${i}`,
      kind: "image",
      x: -24000 + col * 1600,
      y: -12000 + row * 1600,
      width: 1570,
      height: 1570,
      zOrder: i,
      previewSource: `/output/left-${i}.png`,
    });
  }
  for (let i = 0; i < 217; i++) {
    const col = i % 14;
    const row = Math.floor(i / 14);
    rows.push({
      id: `right-${i}`,
      kind: "image",
      x: 500 + col * 2000,
      y: -12000 + row * 2000,
      width: 1980,
      height: 1980,
      zOrder: 300 + i,
      previewSource: `/output/right-${i}.png`,
    });
  }
  const result = selectVisibleSprites(rows, {
    bounds: { left: -25000, right: 29000, top: -13000, bottom: 22000 },
    scale: 0.05,
    maxTexturedSprites: 512,
  });
  assert.equal(result.texturedNodeIds.length, 454);
  const top100 = result.texturedNodeIds.slice(0, 100);
  const leftInTop100 = top100.filter(id => id.startsWith("left-")).length;
  const rightInTop100 = top100.filter(id => id.startsWith("right-")).length;
  assert.ok(leftInTop100 >= 20, `expected left-side nodes in top 100 load queue, got ${leftInTop100}`);
  assert.ok(rightInTop100 >= 20, `expected right-side nodes in top 100 load queue, got ${rightInTop100}`);
});

test("client collab sync preserves texture cache, viewport, and removes revision-gap jargon", () => {
  const script = fs.readFileSync(path.join(root, "neon-workbench/design-sources/script-before-save-bridge.js"), "utf8");
  assert.ok(!script.includes("版本断层"), "must not expose 版本断层 jargon to users");
  assert.match(script, /function clearCanvasPlane\(\{ preserveTextures = false \} = \{\}\)/);
  assert.match(script, /if \(!preserveTextures\) \{\s*canvasSceneTextureCache\.clear\(\);\s*canvasImageDimensions\.clear\(\);/);
  assert.match(script, /async function syncCanvasCollabGap\(\)/);
  assert.match(script, /\/operations\?sinceRevision=/);
  assert.match(script, /preserveViewport:\s*true,\s*preserveTextures:\s*true,\s*silent:\s*true/);
  assert.match(script, /async function flushCanvasViewportSave/);
  assert.match(script, /\/viewport`, \{\s*method: "PUT"/);
  const vpFn = script.slice(script.indexOf("function scheduleCanvasViewportSave()"), script.indexOf("function scheduleCanvasSave("));
  assert.ok(!vpFn.includes("board.patch"), "scheduleCanvasViewportSave must never stage shared board.patch");
});

test("GET /overview returns full-board bounds and compact node tuples for minimap and center-fit reset", async t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bendo-overview-"));
  const harness = makeHttpHarness(tmpDir);
  t.after(async () => {
    await harness.repository.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  await harness.repository.ready();

  await harness.invoke("POST", "/api/canvas/boards", "user-a", { id: "board-ov", title: "大画布" });
  const emptyOv = await harness.invoke("GET", "/api/canvas/boards/board-ov/overview", "user-ro");
  assert.equal(emptyOv.status, 200);
  assert.equal(emptyOv.data.nodeCount, 0);
  assert.equal(emptyOv.data.bounds, null);

  await harness.invoke("POST", "/api/canvas/boards/board-ov/operations", "user-a", {
    baseRevision: 0,
    clientId: "client-a",
    operations: [
      { operationId: "o1", type: "node.upsert", entityId: "n1", after: { id: "n1", kind: "image", x: -12000, y: -4000, width: 800, height: 600 } },
      { operationId: "o2", type: "node.upsert", entityId: "n2", after: { id: "n2", kind: "group", x: 8000, y: 3000, width: 1200, height: 900 } },
    ],
  });

  const ov = await harness.invoke("GET", "/api/canvas/boards/board-ov/overview", "user-ro");
  assert.equal(ov.status, 200);
  assert.equal(ov.data.boardRevision, 1);
  assert.equal(ov.data.nodeCount, 2);
  assert.deepEqual(ov.data.bounds, { left: -12000, top: -4000, right: 9200, bottom: 3900 });
  assert.equal(ov.data.items.length, 2);
});

test("computeCanvasCenterFitTransform centers off-origin canvas content cleanly and #canvasReset calls fitCanvasViewToContent", () => {
  const script = fs.readFileSync(path.join(root, "neon-workbench/design-sources/script-before-save-bridge.js"), "utf8");
  const fnSource = script.slice(
    script.indexOf("function computeCanvasCenterFitTransform("),
    script.indexOf("\nasync function fitCanvasViewToContent("),
  );
  const scope = {
    Math,
    Number,
    CanvasViewRules: { DEFAULT_VIEW: { x: 0, y: 0, scale: 1 } },
    normalizeCanvasScale: s => Math.max(0.02, Math.min(4, s)),
  };
  vm.createContext(scope);
  vm.runInContext(fnSource, scope);

  // Empty board -> DEFAULT_VIEW
  assert.deepEqual({ ...scope.computeCanvasCenterFitTransform(null, { width: 1440, height: 900 }) }, { x: 0, y: 0, scale: 1 });

  // Off-origin large cluster -> centered exactly at viewport center (720, 450)
  const bounds = { left: 10000, top: 4000, right: 16000, bottom: 8000 };
  const tf = scope.computeCanvasCenterFitTransform(bounds, { width: 1440, height: 900 });
  assert.ok(tf.scale > 0.05 && tf.scale < 1, `expected fit scale < 1, got ${tf.scale}`);
  const screenCenterX = tf.x + ((bounds.left + bounds.right) / 2) * tf.scale;
  const screenCenterY = tf.y + ((bounds.top + bounds.bottom) / 2) * tf.scale;
  assert.ok(Math.abs(screenCenterX - 720) <= 1, `expected screenCenterX ~720, got ${screenCenterX}`);
  assert.ok(Math.abs(screenCenterY - 450) <= 1, `expected screenCenterY ~450, got ${screenCenterY}`);

  // Small single node -> never zooms above 100%, still centered
  const smallTf = scope.computeCanvasCenterFitTransform({ left: 3000, top: 2000, right: 3320, bottom: 2240 }, { width: 1440, height: 900 });
  assert.equal(smallTf.scale, 1);
  assert.equal(smallTf.x, Math.round(720 - 3160));
  assert.equal(smallTf.y, Math.round(450 - 2120));

  // Verify #canvasReset and minimap wiring
  assert.match(script, /#canvasReset[\s\S]{0,120}fitCanvasViewToContent\(\{ saveViewport: true \}\)/);
  assert.match(script, /id="canvasMinimap"/);
  assert.match(script, /function initializeCanvasMinimap\(\)/);
});

test("scheduleCanvasSave executes cleanly without undefined next/entityId and image job paths isolate save failures", () => {
  const script = fs.readFileSync(path.join(root, "neon-workbench/design-sources/script-before-save-bridge.js"), "utf8");
  const saveFnSource = script.slice(
    script.indexOf("function scheduleCanvasSave("),
    script.indexOf("\nfunction startCanvasAutoSave("),
  );
  assert.ok(!/\bnext\b/.test(saveFnSource), "scheduleCanvasSave must never reference undefined next");
  assert.ok(!/\bentityId\b/.test(saveFnSource), "scheduleCanvasSave must never reference undefined entityId");

  const calls = [];
  let scheduledFn = null;
  let scheduledDelay = 0;
  const scope = {
    Set,
    String,
    window: { NeonCanvasPerformanceFlags: { dirtySave: true } },
    canvasState: { isRestoring: false, selectionDragging: false, hasUnsavedChanges: false, saveTimer: null },
    isActiveCanvasBoardReadOnly: () => false,
    collectCanvasDirtyOperations: opts => calls.push(["collect", opts]),
    scheduleCanvasMinimapRender: () => calls.push(["minimap"]),
    saveCanvasBoardNow: () => calls.push(["saveNow"]),
    clearTimeout: () => calls.push(["clearTimeout"]),
    setTimeout: (fn, delay) => {
      scheduledFn = fn;
      scheduledDelay = delay;
      calls.push(["setTimeout", delay]);
      return 123;
    },
  };
  vm.createContext(scope);
  vm.runInContext(saveFnSource, scope);

  // Execute scheduleCanvasSave() with both null and scoped node — must never throw ReferenceError
  scope.scheduleCanvasSave();
  assert.equal(scope.canvasState.hasUnsavedChanges, true);
  assert.equal(scheduledDelay, 500);
  assert.equal(typeof scheduledFn, "function");
  assert.ok(calls.some(([k]) => k === "collect"));
  assert.ok(calls.some(([k]) => k === "minimap"));

  scope.scheduleCanvasSave({ dataset: { id: "node-img-1" } });
  const scopedCall = calls.filter(([k]) => k === "collect").at(-1);
  assert.ok(scopedCall[1].nodeIds instanceof Set && scopedCall[1].nodeIds.has("node-img-1"));

  // Execute setCanvasImageDependencyState() when scheduleCanvasSave throws: model must still sync and no exception escapes
  const depFnSource = script.slice(
    script.indexOf("function setCanvasImageDependencyState("),
    script.indexOf("\nfunction syncCanvasImageDependencyModel("),
  );
  const depCalls = [];
  const depScope = {
    console: { warn: () => depCalls.push("warn") },
    refreshCanvasDownstreamNodes: id => depCalls.push(`refresh:${id}`),
    syncCanvasImageDependencyModel: n => depCalls.push(`sync:${n.dataset.imageDependencyState}`),
    scheduleCanvasSave: () => { throw new Error("transient save error"); },
  };
  vm.createContext(depScope);
  vm.runInContext(depFnSource, depScope);
  const fakeNode = { dataset: { id: "img-42", imageDependencyState: "" } };
  depScope.setCanvasImageDependencyState(fakeNode, "running");
  assert.equal(fakeNode.dataset.imageDependencyState, "running");
  assert.deepEqual(depCalls, ["refresh:img-42", "sync:running", "warn"]);

  // Verify createCanvasImageJob wraps scheduleCanvasSave in try/catch after job creation
  const createJobSlice = script.slice(
    script.indexOf("syncCanvasImageJobProgress(node, data.job);"),
    script.indexOf("async function waitForCanvasImageJob("),
  );
  assert.match(createJobSlice, /try\s*\{\s*scheduleCanvasSave\(\);\s*\}\s*catch/);
});

test("computeCollabEdgeIndicator projects off-screen collaborators onto viewport edges and declutters overlaps", () => {
  const script = fs.readFileSync(path.join(root, "neon-workbench/design-sources/script-before-save-bridge.js"), "utf8");
  const fnSource = script.slice(
    script.indexOf("function computeCollabEdgeIndicator("),
    script.indexOf("\nfunction focusCanvasOnWorldPoint("),
  );
  const scope = { Math, Number, Array };
  vm.createContext(scope);
  vm.runInContext(fnSource, scope);

  const view = { x: 0, y: 0, scale: 1, width: 1440, height: 900 };
  const margins = { left: 16, right: 16, top: 72, bottom: 28 };

  // Inside viewport -> no edge badge
  const inside = scope.computeCollabEdgeIndicator(500, 400, view, margins);
  assert.equal(inside.inside, true);

  // Far right -> clamped to right edge pointing right (~0 deg)
  const right = scope.computeCollabEdgeIndicator(4000, 450, view, margins);
  assert.equal(right.inside, false);
  assert.equal(right.edge, "right");
  assert.equal(Math.round(right.x), 1440 - 16);
  assert.ok(Math.abs(right.angleDeg) < 2, `expected ~0 deg right arrow, got ${right.angleDeg}`);

  // Far left -> clamped to left edge pointing left (~180/-180 deg)
  const left = scope.computeCollabEdgeIndicator(-2000, 450, view, margins);
  assert.equal(left.inside, false);
  assert.equal(left.edge, "left");
  assert.equal(Math.round(left.x), 16);
  assert.ok(Math.abs(Math.abs(left.angleDeg) - 180) < 2);

  // Far top -> clamped to top edge pointing up (~-90 deg)
  const top = scope.computeCollabEdgeIndicator(720, -1500, view, margins);
  assert.equal(top.inside, false);
  assert.equal(top.edge, "top");
  assert.equal(Math.round(top.y), 72);
  assert.ok(Math.abs(top.angleDeg + 90) < 2);

  // Far bottom -> clamped to bottom edge pointing down (~+90 deg)
  const bottom = scope.computeCollabEdgeIndicator(720, 2600, view, margins);
  assert.equal(bottom.inside, false);
  assert.equal(bottom.edge, "bottom");
  assert.equal(Math.round(bottom.y), 900 - 28);
  assert.ok(Math.abs(bottom.angleDeg - 90) < 2);

  // Overlapping collaborators on same right edge -> cleanly separated by >= 36px
  const items = [
    { id: "a", edge: "right", x: 1424, y: 450 },
    { id: "b", edge: "right", x: 1424, y: 452 },
  ];
  scope.declutterCollabEdgeIndicators(items, { minX: 60, maxX: 1380, minY: 88, maxY: 856 });
  assert.ok(Math.abs(items[1].y - items[0].y) >= 36, `expected >= 36px separation, got ${Math.abs(items[1].y - items[0].y)}`);
});

test("CanvasSelectionResizeRules eliminates 48px drift, preserves mixed aspect ratios, avoids diagonal jump, and respects fixed-size nodes", () => {
  const script = fs.readFileSync(path.join(root, "neon-workbench/design-sources/script-before-save-bridge.js"), "utf8");
  const fnSource = script.slice(
    script.indexOf("function getCanvasSelectionNodeResizeLimits("),
    script.indexOf("\nfunction collectResidentCanvasSelectionModels("),
  );
  const scope = {
    Math,
    Number,
    String,
    Array,
    Boolean,
    Infinity,
    window: {},
    CanvasGeometryRules: {
      unionRects(rects) {
        const valid = (rects || []).filter(Boolean);
        if (!valid.length) return null;
        return {
          left: Math.min(...valid.map(r => r.left)),
          top: Math.min(...valid.map(r => r.top)),
          right: Math.max(...valid.map(r => r.right)),
          bottom: Math.max(...valid.map(r => r.bottom)),
        };
      },
    },
    resolveNodeVisualGeometry(model) {
      const flora = model.kind !== "group";
      const header = flora ? 48 : 0;
      return {
        outerBounds: {
          left: Number(model.x) || 0,
          top: (Number(model.y) || 0) + header,
          right: (Number(model.x) || 0) + (Number(model.width) || 400),
          bottom: (Number(model.y) || 0) + header + (Number(model.height) || 400),
        },
      };
    },
    getCanvasModelAlignmentRect(model) {
      return {
        left: Number(model.x) || 0,
        top: Number(model.y) || 0,
        right: (Number(model.x) || 0) + (Number(model.width) || 400),
        bottom: (Number(model.y) || 0) + (Number(model.height) || 400),
      };
    },
  };
  vm.createContext(scope);
  vm.runInContext(fnSource, scope);
  const rules = scope.window.CanvasSelectionResizeRules;
  assert.ok(rules, "CanvasSelectionResizeRules should be exported");

  // 1. Mixed aspect ratios (1:4 vertical ladder + 2:1 landscape + square + fixed audio)
  const nodes = [
    { id: "tall", kind: "image", uploadOnly: true, imageSrc: "/output/tall.png", x: 100, y: 100, width: 160, height: 640 },
    { id: "wide", kind: "image", uploadOnly: true, imageSrc: "/output/wide.png", x: 320, y: 100, width: 640, height: 320 },
    { id: "sq", kind: "image", uploadOnly: true, imageSrc: "/output/sq.png", x: 320, y: 500, width: 400, height: 400 },
    { id: "aud", kind: "audio", x: 1000, y: 100, width: 400, height: 128 },
  ];
  const plan = rules.createResizePlan(nodes, scope.resolveNodeVisualGeometry);
  assert.ok(plan);
  // minFactor should be governed by tall's short edge: 48 / 160 = 0.3
  assert.ok(Math.abs(plan.minFactor - 0.3) < 1e-6, `expected minFactor 0.3, got ${plan.minFactor}`);

  // Extreme shrink attempt -> clamps cleanly at 0.3; aspect ratios stay exact, no overlap, audio keeps 400x128
  const extremeShrink = rules.computeResizeFactor(plan.startBounds, -2000, -2000, {
    corner: "se",
    minFactor: plan.minFactor,
    maxFactor: plan.maxFactor,
  });
  assert.equal(extremeShrink.clampedMin, true);
  assert.ok(Math.abs(extremeShrink.factor - 0.3) < 1e-6);
  const shrunk = rules.applyResizeFactor(plan, extremeShrink.factor, extremeShrink);
  const tallShrunk = shrunk.find(n => n.id === "tall");
  const wideShrunk = shrunk.find(n => n.id === "wide");
  const audShrunk = shrunk.find(n => n.id === "aud");
  assert.ok(Math.abs(tallShrunk.width - 48) < 1e-6);
  assert.ok(Math.abs(tallShrunk.height - 192) < 1e-6, `tall aspect ratio preserved: ${tallShrunk.width}x${tallShrunk.height}`);
  assert.ok(Math.abs(wideShrunk.width / wideShrunk.height - 2) < 1e-6);
  // Zero overlap between tall (right = 100 + 48 = 148) and wide (left = 100 + 220*0.3 = 166)
  assert.ok(tallShrunk.x + tallShrunk.width < wideShrunk.x, "shrunk images must never overlap");
  // Audio node keeps exact fixed dimensions
  assert.equal(audShrunk.width, 400);
  assert.equal(audShrunk.height, 128);

  // 2. Repeated 0.5x -> 2.0x scaling has ZERO 48px vertical drift on Flora + Group nodes
  const driftNodes = [
    { id: "n1", kind: "image", uploadOnly: true, imageSrc: "/output/a.png", x: 200, y: 120, width: 400, height: 300 },
    { id: "n2", kind: "image", uploadOnly: true, imageSrc: "/output/b.png", x: 700, y: 520, width: 400, height: 300 },
    { id: "g1", kind: "group", x: 180, y: 100, width: 960, height: 800, groupMembers: ["n1", "n2"] },
  ];
  const planDown = rules.createResizePlan(driftNodes, scope.resolveNodeVisualGeometry);
  const half = rules.applyResizeFactor(planDown, 0.5, { anchorX: planDown.startBounds.left, anchorY: planDown.startBounds.top });
  const planUp = rules.createResizePlan(half, scope.resolveNodeVisualGeometry);
  const back = rules.applyResizeFactor(planUp, 2.0, { anchorX: planUp.startBounds.left, anchorY: planUp.startBounds.top });
  driftNodes.forEach((orig, idx) => {
    assert.ok(Math.abs(back[idx].x - orig.x) < 1e-6, `${orig.id} x drifted: ${back[idx].x} vs ${orig.x}`);
    assert.ok(Math.abs(back[idx].y - orig.y) < 1e-6, `${orig.id} y drifted: ${back[idx].y} vs ${orig.y}`);
    assert.ok(Math.abs(back[idx].width - orig.width) < 1e-6);
    assert.ok(Math.abs(back[idx].height - orig.height) < 1e-6);
  });

  // 3. Diagonal dot-product projection across 360-degree sweep has zero discontinuous quadrant flip
  const box = { left: 0, top: 0, right: 1000, bottom: 500 };
  for (const corner of ["se", "nw", "ne", "sw"]) {
    let prev = null;
    for (let deg = 0; deg <= 360; deg += 5) {
      const rad = (deg * Math.PI) / 180;
      const r = rules.computeResizeFactor(box, Math.cos(rad) * 200, Math.sin(rad) * 200, { corner, minFactor: 0.05, maxFactor: 8 });
      if (prev !== null) {
        assert.ok(Math.abs(r.rawFactor - prev) < 0.05, `corner=${corner} discontinuous jump at ${deg}deg: ${prev} -> ${r.rawFactor}`);
      }
      prev = r.rawFactor;
    }
  }
  // Dragging nw corner up-left pins bottom-right anchor
  const nwScale = rules.computeResizeFactor(planDown.startBounds, -100, -100, { corner: "nw", minFactor: 0.05, maxFactor: 8 });
  assert.ok(nwScale.factor > 1);
  assert.equal(nwScale.anchorX, planDown.startBounds.right);
  assert.equal(nwScale.anchorY, planDown.startBounds.bottom);
});

test("beginCanvasSelectionResize handles 5% Scene unmounted nodes + groups, isolates virtualStore mid-drag, rolls back on pointercancel, and commits cleanly", async () => {
  const script = fs.readFileSync(path.join(root, "neon-workbench/design-sources/script-before-save-bridge.js"), "utf8");
  const fnSource = script.slice(
    script.indexOf("function getCanvasSelectionNodeResizeLimits("),
    script.indexOf("\nfunction beginCanvasNodeResize("),
  );

  function createHarness({ readOnly = false } = {}) {
    const listeners = new Map();
    const virtualMap = new Map();
    const stagedOps = [];
    const undoRecords = [];
    const statusLog = [];
    const invalidatedPorts = [];
    let saveCount = 0;
    let expandCalls = [];
    let membershipCalls = 0;
    let loadCalls = [];
    const selectionBoxAttrs = new Map();

    const authoritativeModels = [
      { id: "img1", kind: "image", uploadOnly: true, imageSrc: "/output/pic1.png", prompt: "keep-me-1", assetId: "a1", x: 0, y: 0, width: 400, height: 200 },
      { id: "grp1", kind: "group", x: 500, y: 0, width: 500, height: 400, groupMembers: ["img2"] },
      { id: "img2", kind: "image", uploadOnly: true, imageSrc: "/output/pic2.png", prompt: "keep-me-2", assetId: "a2", x: 540, y: 60, width: 400, height: 200 },
    ];

    const scope = {
      Math, Number, String, Array, Boolean, Infinity, Set, Map, Promise, Error, Object,
      window: {
        addEventListener(type, fn) {
          if (!listeners.has(type)) listeners.set(type, new Set());
          listeners.get(type).add(fn);
        },
        removeEventListener(type, fn) {
          listeners.get(type)?.delete(fn);
        },
      },
      document: {
        querySelector(sel) {
          if (sel === "#infiniteCanvas") return { getBoundingClientRect: () => ({ left: 0, top: 0, width: 1000, height: 800 }), offsetWidth: 1000, offsetHeight: 800 };
          if (sel === "#canvasSelectionBox") return {
            setAttribute: (k, v) => selectionBoxAttrs.set(k, v),
            removeAttribute: (k) => selectionBoxAttrs.delete(k),
          };
          return null;
        },
      },
      requestAnimationFrame: (fn) => { fn(); return 1; },
      cancelAnimationFrame: () => {},
      canvasState: {
        activeBoardId: "board-1",
        selectionRevision: 7,
        scale: 0.05,
        selectionDragging: false,
        selectedIds: new Set(["img1", "grp1"]),
        selectedSceneItems: new Map([
          ["img1", { id: "img1", kind: "image", x: 0, y: 0, width: 400, height: 200, previewSource: "/thumb/1.webp" }],
          ["grp1", { id: "grp1", kind: "group", x: 500, y: 0, width: 500, height: 400 }],
        ]),
      },
      canvasPagedStore: { deletedNodeIds: new Set() },
      canvasVirtualStore: {
        get: (id) => virtualMap.get(String(id)),
        getMounted: () => null,
        mergeSerialized: (id, next) => { virtualMap.set(String(id), { ...(virtualMap.get(String(id)) || {}), ...next }); },
      },
      CanvasGeometryRules: {
        unionRects(rects) {
          const valid = (rects || []).filter(Boolean);
          if (!valid.length) return null;
          return {
            left: Math.min(...valid.map(r => r.left)),
            top: Math.min(...valid.map(r => r.top)),
            right: Math.max(...valid.map(r => r.right)),
            bottom: Math.max(...valid.map(r => r.bottom)),
          };
        },
      },
      isActiveCanvasBoardReadOnly: () => readOnly,
      setCanvasStatus: (msg) => statusLog.push(msg),
      getCanvasNode: () => null,
      syncCanvasNodeModel: (n) => n,
      toCanvasOperationNode: (m) => ({ ...m }),
      sameCanvasOperationValue: (a, b) => JSON.stringify(a) === JSON.stringify(b),
      getCanvasViewportCoordinates: () => ({ unitX: 1, unitY: 1 }),
      resolveNodeVisualGeometry(model) {
        const flora = model.kind !== "group";
        const header = flora ? 48 : 0;
        return {
          outerBounds: {
            left: Number(model.x) || 0,
            top: (Number(model.y) || 0) + header,
            right: (Number(model.x) || 0) + (Number(model.width) || 400),
            bottom: (Number(model.y) || 0) + header + (Number(model.height) || 400),
          },
        };
      },
      getCanvasModelAlignmentRect: (m) => ({ left: m.x, top: m.y, right: m.x + m.width, bottom: m.y + m.height }),
      invalidateCanvasRepresentationPortCache: (id) => invalidatedPorts.push(String(id)),
      applyCanvasNodeSize: () => {},
      updateCanvasNodePosition: () => {},
      renderCanvasSceneLayer: () => {},
      updateCanvasSelectionFrame: () => {},
      renderCanvasConnectionsNow: () => {},
      scheduleCanvasImageQualityUpdate: () => {},
      scheduleCanvasSceneRender: () => {},
      scheduleCanvasConnectionRender: () => {},
      getCanvasGroupAncestorIds: () => [],
      expandCanvasGroupFrameToMembers: (id) => { expandCalls.push(String(id)); return false; },
      updateCanvasGroupMembership: () => { membershipCalls += 1; return []; },
      recordCanvasUndo: (rec) => undoRecords.push(rec),
      stageCanvasOperation: (op, opts) => stagedOps.push({ op, opts }),
      scheduleCanvasSave: () => { saveCount += 1; },
      loadCanvasSelectedModels: async (ids, opts) => {
        loadCalls.push({ ids: [...ids], opts });
        return {
          nodes: authoritativeModels.map(m => ({ ...m })),
          assertCurrent: () => {},
        };
      },
    };
    vm.createContext(scope);
    vm.runInContext(fnSource, scope);
    const fire = (type, ev) => {
      for (const fn of [...(listeners.get(type) || [])]) fn(ev);
    };
    return { scope, fire, virtualMap, stagedOps, undoRecords, statusLog, invalidatedPorts, getSaveCount: () => saveCount, expandCalls, getMembershipCalls: () => membershipCalls, loadCalls, selectionBoxAttrs };
  }

  // Case A: 5% Scene mode unmounted nodes + group with unmounted member -> loads full models, isolates virtualStore during drag, commits with all business fields intact
  const h1 = createHarness();
  await h1.scope.beginCanvasSelectionResize({
    button: 0, pointerId: 11, clientX: 500, clientY: 500, isTrusted: false,
    currentTarget: { dataset: { resizeCorner: "se" } },
    preventDefault() {}, stopPropagation() {},
  });
  assert.equal(h1.loadCalls.length, 1);
  assert.equal(h1.loadCalls[0].opts.includeGroupMembers, true);
  assert.equal(h1.scope.canvasState.selectionDragging, true);
  // Drag shrink at 5% zoom (-25px screen = -500px world)
  h1.fire("pointermove", { pointerId: 11, clientX: 475, clientY: 490 });
  // Must NOT pollute canvasVirtualStore mid-drag!
  assert.equal(h1.virtualMap.size, 0, "virtualStore must remain clean during pointermove");
  assert.ok(h1.invalidatedPorts.includes("img1") && h1.invalidatedPorts.includes("img2"));
  // Release -> commits all 3 authoritative models (img1, grp1, img2) with imageSrc/prompt/assetId preserved
  h1.fire("pointerup", { type: "pointerup", pointerId: 11, clientX: 475, clientY: 490 });
  assert.equal(h1.scope.canvasState.selectionDragging, false);
  assert.equal(h1.virtualMap.size, 3);
  assert.equal(h1.virtualMap.get("img1").imageSrc, "/output/pic1.png");
  assert.equal(h1.virtualMap.get("img1").prompt, "keep-me-1");
  assert.equal(h1.virtualMap.get("img2").assetId, "a2");
  assert.ok(h1.virtualMap.get("img1").width < 400 && h1.virtualMap.get("img2").width < 400);
  assert.equal(h1.expandCalls.includes("grp1"), true);
  assert.equal(h1.getMembershipCalls(), 1);
  assert.equal(h1.undoRecords.length, 1);
  assert.equal(h1.stagedOps.length, 3);
  assert.equal(h1.stagedOps[0].opts?.applyLocal, true);
  assert.equal(h1.getSaveCount(), 1);
  // Unselected member preview cleaned up after commit
  assert.equal(h1.scope.canvasState.selectedSceneItems.has("img2"), false);

  // Case B: pointercancel mid-drag MUST roll back cleanly and NEVER commit/save/record undo
  const h2 = createHarness();
  await h2.scope.beginCanvasSelectionResize({
    button: 0, pointerId: 22, clientX: 500, clientY: 500, isTrusted: false,
    currentTarget: { dataset: { resizeCorner: "se" } },
    preventDefault() {}, stopPropagation() {},
  });
  h2.fire("pointermove", { pointerId: 22, clientX: 470, clientY: 480 });
  assert.ok(h2.scope.canvasState.selectedSceneItems.get("img1").width < 400);
  h2.fire("pointercancel", { type: "pointercancel", pointerId: 22, clientX: 470, clientY: 480 });
  assert.equal(h2.scope.canvasState.selectionDragging, false);
  assert.equal(h2.scope.canvasState.selectedSceneItems.get("img1").width, 400, "pointercancel must restore original width");
  assert.equal(h2.virtualMap.size, 0, "pointercancel must not mutate virtualStore");
  assert.equal(h2.undoRecords.length, 0, "pointercancel must not record undo");
  assert.equal(h2.stagedOps.length, 0, "pointercancel must not stage ops");
  assert.equal(h2.getSaveCount(), 0, "pointercancel must not save");

  // Case C: Read-only board blocks resize immediately
  const h3 = createHarness({ readOnly: true });
  await h3.scope.beginCanvasSelectionResize({
    button: 0, pointerId: 33, clientX: 500, clientY: 500, isTrusted: false,
    currentTarget: { dataset: { resizeCorner: "se" } },
    preventDefault() {}, stopPropagation() {},
  });
  assert.equal(h3.loadCalls.length, 0);
  assert.match(h3.statusLog[0] || "", /只读/);
});

test("multi-user collab cursor avoids lucide full-DOM scans, batches remote operations, and updates Light nodes in place", () => {
  const script = fs.readFileSync(path.join(root, "neon-workbench/design-sources/script-before-save-bridge.js"), "utf8");

  // 1. Verify renderCanvasCollabCursor never calls lucide.createIcons, uses inline SVG, rAF edge updates, and throttled minimap
  const cursorSlice = script.slice(
    script.indexOf("const canvasCollabViewportSize ="),
    script.indexOf("\nfunction applyCanvasCollabOperations("),
  );
  assert.doesNotMatch(cursorSlice, /lucide\??\.createIcons/, "renderCanvasCollabCursor must never invoke global lucide.createIcons");
  assert.match(cursorSlice, /COLLAB_CURSOR_POINTER_SVG/);
  assert.match(cursorSlice, /translate3d\(/);
  assert.match(cursorSlice, /scheduleCanvasCollabEdgeUpdate\(\)/);
  assert.match(cursorSlice, /scheduleCanvasMinimapRender\(\{\s*throttled:\s*true\s*\}\)/);

  // 2. Execute applyCanvasCollabOperations with 30 Light node upserts -> 0 unmounts, 30 in-place light repaints, 1 batched stacking/render/selection flush
  const opStart = script.indexOf("function applyCanvasOperationLocally(");
  const opEnd = script.indexOf("\nfunction ", opStart + 40);
  const opsSource = script.slice(opStart, opEnd) + "\n" + script.slice(
    script.indexOf("function applyCanvasCollabOperations("),
    script.indexOf("\n/**\n * A gap means this client missed a batch"),
  );

  const lightNodes = new Map();
  let unmountCalls = 0;
  let paintCalls = 0;
  let stackCalls = 0;
  let sceneRenderCalls = 0;
  let minimapRenderCalls = 0;
  let selectionChangeCalls = 0;
  let connectionRenderCalls = 0;

  for (let i = 0; i < 30; i += 1) {
    const id = `light-${i}`;
    lightNodes.set(id, {
      dataset: { id, virtualLevel: "light", floraNode: "true", x: "0", y: "0", width: "300", height: "200", zOrder: String(i) },
      style: { props: {}, setProperty(k, v) { this.props[k] = v; } },
      paintLightVisual() { paintCalls += 1; },
    });
  }

  const scope = {
    Array, Object, String, Number, Boolean, Set, Map, JSON,
    window: {},
    canvasState: { selectedIds: new Set(), selectedSceneItems: new Map(), boards: [], activeBoardId: "b1", activeBoardTitle: "T" },
    canvasPagedStore: {
      applyCommitted: (ops) => ops.length,
      getMounted: (id) => lightNodes.get(String(id)) || null,
      setMounted: () => {},
    },
    canvasRepresentation: { ui: new Map(), enabled: () => true },
    canvasVirtualizer: {
      unmountId: () => { unmountCalls += 1; },
      schedule: () => {},
    },
    getCanvasNode: () => null,
    unpinCanvasNode: () => {},
    unmountCanvasVirtualNode: () => {},
    invalidateCanvasRepresentationPortCache: () => {},
    applyCanvasNodeSize: () => {},
    updateCanvasNodePosition: () => {},
    syncCanvasNodeStacking: () => { stackCalls += 1; },
    syncCanvasOverviewNode: () => {},
    removeCanvasOverviewNode: () => {},
    recordCanvasPersistedOperations: () => {},
    scheduleCanvasSceneRender: () => { sceneRenderCalls += 1; },
    scheduleCanvasMinimapRender: () => { minimapRenderCalls += 1; },
    scheduleCanvasConnectionRender: () => { connectionRenderCalls += 1; },
    dispatchCanvasSelectionChange: () => { selectionChangeCalls += 1; },
    renderCanvasBoardList: () => {},
    dispatchCanvasBoardChanged: () => {},
  };
  vm.createContext(scope);
  vm.runInContext(opsSource, scope);

  const remoteBatch = Array.from({ length: 30 }, (_, i) => ({
    type: "node.upsert",
    entityId: `light-${i}`,
    before: { id: `light-${i}`, kind: "image", x: 0, y: 0, width: 300, height: 200 },
    after: { id: `light-${i}`, kind: "image", x: i * 100, y: 50, width: 320, height: 220, zOrder: i },
  }));
  scope.applyCanvasCollabOperations(remoteBatch);

  assert.equal(unmountCalls, 0, "Light nodes must update in place without unmounting");
  assert.equal(paintCalls, 30, "Each updated Light node should repaint in place");
  assert.equal(stackCalls, 1, "Batch of 30 ops must trigger syncCanvasNodeStacking only once");
  assert.equal(sceneRenderCalls, 1, "Batch of 30 ops must trigger scheduleCanvasSceneRender only once");
  assert.equal(minimapRenderCalls, 1, "Batch of 30 ops must trigger scheduleCanvasMinimapRender only once");
  assert.equal(selectionChangeCalls, 1, "Batch of 30 ops must trigger dispatchCanvasSelectionChange only once");
  assert.equal(connectionRenderCalls, 1, "Batch of 30 ops must trigger scheduleCanvasConnectionRender only once");
  assert.equal(lightNodes.get("light-5").dataset.x, "500");
  assert.equal(lightNodes.get("light-5").style.props["--flora-node-width"], "320px");

  // 3. Verify preserveTextures resync keeps previous double-buffered scene frame instead of calling canvasSceneLayer.clear()
  const clearStart = script.indexOf("function clearCanvasPlane(");
  const clearSlice = script.slice(
    clearStart,
    script.indexOf("canvasSceneInteractionSequence += 1;", clearStart),
  );
  assert.match(clearSlice, /if\s*\(!preserveTextures\)\s*\{\s*canvasSceneLayer\?\.clear\(\);/);
});

test("scene texture cache uses visible-set LRU (>=1500), zero hot-loop DOM queries, cached Path2D/theme, and debounced hover-ports", () => {
  const script = fs.readFileSync(path.join(root, "neon-workbench/design-sources/script-before-save-bridge.js"), "utf8");
  const sceneLayerSrc = fs.readFileSync(path.join(root, "neon-workbench/design-sources/canvas-scene-layer.js"), "utf8");
  const hostSrc = fs.readFileSync(path.join(root, "neon-workbench/design-sources/canvas-representation-host.js"), "utf8");
  const workerSrc = fs.readFileSync(path.join(root, "neon-workbench/design-sources/canvas-db-worker.js"), "utf8");

  // 1. Verify worker and host no longer truncate texturedNodeIds at 512
  assert.match(workerSrc, /maxTexturedSprites:\s*1500/);
  assert.doesNotMatch(hostSrc, /texturedIds\]\.slice\(0,\s*512\)/);

  // 2. Verify LRU + visible-set protection + zero querySelector inside frame context for 654 nodes
  const texSource = script.slice(
    script.indexOf("const CANVAS_SCENE_TEXTURE_BASE_LIMIT ="),
    script.indexOf("\nlet canvasSceneOriginalPriorityKeys ="),
  );
  let querySelectorCalls = 0;
  const texScope = {
    Map, Set, String, Number, Boolean, Math, Date, Promise, Object, Error,
    document: { querySelector: () => { querySelectorCalls += 1; return null; } },
    window: {
      devicePixelRatio: 1,
      ImageLoadingRules: { chooseCanvasImageQuality: () => "thumbnail" },
      imageResources: { requestThumbnail: () => new Promise(() => {}) },
    },
    canvasState: { x: 0, y: 0, scale: 0.15 },
    canvasDetailReady: true,
    canvasSceneTextureCache: new Map(),
    canvasSceneOriginalDemand: new Set(),
    canvasSceneOriginalPixels: 0,
    canvasImageDimensions: new Map(),
    canvasMediaScheduler: { cancelKey: () => {}, isPending: () => false, enqueue: () => "t" },
    scheduleCanvasSceneRender: () => {},
    scheduleCanvasSceneTextureRender: () => {},
  };
  vm.createContext(texScope);
  vm.runInContext(texSource, texScope);
  vm.runInContext("canvasSceneFrameContext = { viewportWidth: 1440, viewportHeight: 900, displayUnit: 1, dpr: 1, scale: 0.15, x: 0, y: 0 };", texScope);
  for (let i = 0; i < 654; i += 1) {
    const key = `/output/img-${i}.png`;
    texScope.canvasSceneTextureCache.set(key, { state: "ready", image: { id: i }, thumbnail: { id: i }, width: 400, height: 300, quality: "thumbnail", hasSeparateThumbnail: true });
    const img = texScope.resolveCanvasSceneTexture(key, { x: (i % 30) * 100, y: Math.floor(i / 30) * 100, width: 80, height: 60 });
    assert.equal(img.id, i);
  }
  assert.equal(querySelectorCalls, 0, "resolveCanvasSceneTexture must not call document.querySelector during frame render");
  assert.equal(texScope.canvasSceneTextureCache.size, 654, "All 654 visible textures must stay cached without FIFO eviction");

  // Add 1000 offscreen textures -> eviction drops offscreen textures first and NEVER evicts any of the 654 visible textures
  for (let i = 0; i < 1000; i += 1) {
    texScope.canvasSceneTextureCache.set(`/output/offscreen-${i}.png`, { state: "ready", image: {}, thumbnail: {}, width: 100, height: 100, quality: "thumbnail" });
  }
  texScope.evictCanvasSceneTextures();
  for (let i = 0; i < 654; i += 1) {
    assert.equal(texScope.canvasSceneTextureCache.has(`/output/img-${i}.png`), true, `visible texture ${i} must never be evicted`);
  }

  // 3. Verify CanvasSceneLayer caches Path2D per icon and caches getComputedStyle across frames
  let computedStyleCalls = 0;
  let path2dConstructs = 0;
  class FakePath2D {
    constructor(d) { this.d = d; path2dConstructs += 1; }
  }
  const makeCtx = () => ({
    save() {}, restore() {}, translate() {}, scale() {}, clearRect() {}, beginPath() {}, stroke() {},
    strokeRect() {}, fillRect() {}, rect() {}, roundRect() {}, fill() {}, clip() {}, drawImage() {},
    moveTo() {}, lineTo() {}, bezierCurveTo() {}, setLineDash() {}, fillText() {},
    measureText: () => ({ width: 20 }),
    setTransform() {},
  });
  const fakeDoc = {
    documentElement: { dataset: { theme: "dark" }, className: "dark" },
    body: { className: "" },
    defaultView: {
      getComputedStyle() {
        computedStyleCalls += 1;
        return { getPropertyValue: () => "#00ff41" };
      },
    },
    createElement: () => ({ width: 1, height: 1, style: {}, getContext: () => makeCtx() }),
  };
  const fakeCanvas = { width: 1, height: 1, style: {}, ownerDocument: fakeDoc, getContext: () => makeCtx() };
  const layerScope = {
    window: {}, Path2D: FakePath2D, Map, Set, Array, Object, Number, String, Math, Boolean,
    CanvasVirtualizationRules: {
      getNodeRect: (n) => ({ left: n.x, top: n.y, right: n.x + n.width, bottom: n.y + n.height }),
      getImageContentRect: (env) => env,
    },
    CanvasGeometryRules: {
      getImageContentRect: (_n, env) => env,
    },
  };
  layerScope.globalThis = layerScope;
  layerScope.window.CanvasVirtualizationRules = layerScope.CanvasVirtualizationRules;
  layerScope.window.CanvasGeometryRules = layerScope.CanvasGeometryRules;
  vm.createContext(layerScope);
  vm.runInContext(sceneLayerSrc, layerScope);
  const SceneLayerCtor = layerScope.CanvasSceneLayer || layerScope.window.CanvasSceneLayer;
  const layer = new SceneLayerCtor({ canvas: fakeCanvas, devicePixelRatio: 1 });
  layer.resize(1200, 800, 0);
  const visualNodes = Array.from({ length: 120 }, (_, i) => ({
    id: `n-${i}`, kind: "image", x: (i % 12) * 80, y: Math.floor(i / 12) * 80, width: 60, height: 50, zOrder: i, icon: i % 2 === 0 ? "image" : "box", title: `N${i}`,
  }));
  const renderOpts = {
    visualNodes,
    visualConnections: [],
    texturedNodeIds: [],
    transform: { x: 0, y: 0, scale: 1 },
    resolveNodeBounds: (_n, env) => env,
  };
  layer.render(renderOpts);
  layer.render(renderOpts);
  assert.equal(computedStyleCalls, 1, "getComputedStyle should be cached across frames when theme is unchanged");
  assert.ok(path2dConstructs <= 2, `Path2D should be cached per unique icon, got ${path2dConstructs} constructions for 240 draws`);

  // 4. Verify CanvasRepresentationHost uses rAF coalescing and hover-ports debounce
  assert.match(hostSrc, /this\.hoverFrame=root\.requestAnimationFrame\(processHoverMove\)/);
  assert.match(hostSrc, /this\.hoverPortTimer=root\.setTimeout/);
  assert.match(hostSrc, /this\.viewportResizeObserver/);
});

test("image generation nodes use dynamic per-model reference limits (6-14 images) and surface validation errors as failed instead of green running", () => {
  const imageModelRules = require(path.join(root, "host-sources/app/image-model-rules.js"));
  const imageResRules = require(path.join(root, "host-sources/app/image-resolution-rules.js"));
  const script = fs.readFileSync(path.join(root, "neon-workbench/design-sources/script-before-save-bridge.js"), "utf8");
  const composer = fs.readFileSync(path.join(root, "neon-workbench/design-sources/flora-generator-composer.js"), "utf8");

  // 1. Dynamic model reference limits across backend & shared resolution rules
  assert.equal(imageModelRules.maxReferenceImagesForModel("gemini-nano-banana-3"), 14);
  assert.equal(imageModelRules.maxReferenceImagesForModel("nano-banana-pro"), 14);
  assert.equal(imageModelRules.maxReferenceImagesForModel("zhenzhen-image-nb-pro-lowprice"), 14);
  assert.equal(imageModelRules.maxReferenceImagesForModel("gpt-image-2"), 8);
  assert.equal(imageModelRules.maxReferenceImagesForModel("midjourney"), 4);
  assert.equal(imageModelRules.maxReferenceImagesForModel("custom-model", { maxReferenceImages: 10 }), 10);
  assert.equal(imageResRules.maxReferenceImagesForModel("gemini-nano-banana-3"), 14);
  assert.equal(imageResRules.normalizeImageParameterProfile(imageModelRules.imageParametersForModel({ id: "gemini-nano-banana-3", providerHost: "api.apimart.ai" })).maxReferenceImages, 14);

  // 2. Execute getCanvasImageReferenceLimit + getCanvasPromptImageRequest + getCanvasPositionedImageRequest with 6 and 8 refs
  const limitStart = script.indexOf("function getCanvasImageReferenceLimit(");
  const limitEnd = script.indexOf("\nlet canvasReferenceCatalogCache;", limitStart);
  const reqStart = script.indexOf("function getCanvasPromptImageRequest(");
  const reqEnd = script.indexOf("\nfunction getCanvasImageReferenceSlots(", reqStart);
  const statusStart = script.indexOf("function canvasNodeStatusState(");
  const statusEnd = script.indexOf("\nfunction canvasNodeStatusHasContent(", statusStart);
  const combinedSource = [
    script.slice(limitStart, limitEnd),
    script.slice(reqStart, reqEnd),
    script.slice(statusStart, statusEnd),
  ].join("\n");

  let currentModel = "gemini-nano-banana-3";
  const makeRefs = (count) => Array.from({ length: count }, (_, i) => ({
    key: `image:src-${i + 1}:output`,
    sourceNodeId: `src-${i + 1}`,
    sourcePort: "output",
    url: `/output/ref-${i + 1}.png`,
    originalUrl: `/output/ref-${i + 1}.png`,
  }));
  const makeMentions = (count) => Array.from({ length: count }, (_, i) => ({
    type: "image",
    label: `@图片${i + 1}`,
    referencePosition: i + 1,
    sourceNodeId: `src-${i + 1}`,
    sourcePort: "output",
    offset: i * 5,
  }));

  let activeRefs = makeRefs(6);
  let activeMentions = makeMentions(6);
  const scope = {
    Number, String, Boolean, Array, Map, Set, Math, Object, Infinity,
    window: { ImageResolutionRules: imageResRules },
    canvasImageModelCandidates: [],
    getCanvasNodeKind: () => "image",
    isMidjourneyModel: (id) => String(id || "").toLowerCase().includes("midjourney"),
    getCanvasImageCatalogModel: (id) => ({ id }),
    getCanvasPhotoPromptReferenceState: () => null,
    readCanvasPromptMentions: () => activeMentions,
    findUnboundCanvasPromptMentions: () => [],
    canvasPromptMaterialCompatibility: () => ({ ok: true }),
    findCanvasReferenceConnection: () => true,
    resolveCanvasPromptMaterial: () => ({ ok: true }),
    resolveCanvasPromptImage: (_n, m) => activeRefs[(m.referencePosition || 1) - 1] || null,
    getCanvasImageReferenceSlots: () => activeRefs,
  };
  vm.createContext(scope);
  vm.runInContext(combinedSource, scope);

  const makeNode = (model) => ({
    dataset: { id: "gen-1", canvasEngine: "api", canvasModel: model },
    querySelector: (sel) => (sel === ".canvas-node-model" ? { value: model } : sel === ".canvas-node-prompt" ? { value: activeMentions.map(m => m.label).join(" ") } : null),
  });

  // 6 refs on gemini-nano-banana-3 -> ALLOWED (all 6 passed through!)
  const res6 = scope.getCanvasPromptImageRequest(makeNode("gemini-nano-banana-3"), activeMentions.map(m => m.label).join(" "), activeRefs);
  assert.equal(res6.error, undefined);
  assert.equal(res6.refs.length, 6);

  // 8 refs on gemini-nano-banana-3 -> ALLOWED (all 8 passed through!)
  activeRefs = makeRefs(8);
  activeMentions = makeMentions(8);
  const res8 = scope.getCanvasPromptImageRequest(makeNode("gemini-nano-banana-3"), activeMentions.map(m => m.label).join(" "), activeRefs);
  assert.equal(res8.error, undefined);
  assert.equal(res8.refs.length, 8);

  // 6 refs on midjourney (limit 4) -> rejected with explicit Chinese error message
  activeRefs = makeRefs(6);
  activeMentions = makeMentions(6);
  const resMj = scope.getCanvasPromptImageRequest(makeNode("midjourney"), activeMentions.map(m => m.label).join(" "), activeRefs);
  assert.match(resMj.error || "", /当前模型最多支持 4 张参考图/);

  // 3. Verify canvasNodeStatusState NEVER misclassifies validation/limit messages as "running" (green)
  assert.equal(scope.canvasNodeStatusState("当前模型最多提交 4 张参考图，请减少提示词引用。"), "failed");
  assert.equal(scope.canvasNodeStatusState("当前模型最多支持 4 张参考图，请减少提示词引用。"), "failed");
  assert.equal(scope.canvasNodeStatusState("请输入提示词"), "failed");
  assert.equal(scope.canvasNodeStatusState("请选择模型"), "failed");
  assert.equal(scope.canvasNodeStatusState("正在生成图片..."), "running");
  assert.equal(scope.canvasNodeStatusState("编辑中..."), "running");
  assert.equal(scope.canvasNodeStatusState("生成完成"), "done");

  // 4. Verify composer syncStatus shows limit/reduction guidance and dynamically checks model reference limit
  assert.match(composer, /最多\(\?:支持\|提交\)\|请减少/);
  assert.match(composer, /root\.getCanvasImageReferenceLimit\(state\.node\)/);
  assert.match(composer, /syncStatus:\s*syncNodeStatus/);
});

test("video poster cache prevents cyclic flicker on 45+ visible video nodes, protects visible set, downsamples to 480px, batches redraw, and caches persisted posters", async () => {
  const visualsSrc = fs.readFileSync(
    path.join(__dirname, "design-sources", "canvas-node-visuals.js"),
    "utf8",
  );
  const scriptSrc = fs.readFileSync(
    path.join(__dirname, "design-sources", "script-before-save-bridge.js"),
    "utf8",
  );
  assert.match(scriptSrc, /window\.CanvasNodeVisuals\?\.beginPosterFrame\?\.\(\);\s*\r?\n\s*layer\.render\(renderOptions\);/);

  let fakeNow = 1_700_000_000_000;
  let inFlight = 0;
  let maxInFlight = 0;
  let textureRenderCalls = 0;
  let immediateRenderCalls = 0;
  let fullClosed = 0;
  let thumbClosed = 0;
  const fetchLog = [];
  const failOnceSources = new Set(["/output/video-retry.mp4"]);

  const FakeDate = class extends Date {
    static now() { return fakeNow; }
  };

  const scope = {
    Math, Number, String, Boolean, Array, Map, Set, Object, Promise, Error, DOMException,
    URL, URLSearchParams, AbortController, setTimeout, clearTimeout,
    Date: FakeDate,
    location: { href: "http://127.0.0.1:33200/canvas", origin: "http://127.0.0.1:33200" },
    document: { createElement: () => ({ getContext: () => ({ drawImage() {} }) }) },
    scheduleCanvasSceneTextureRender: () => { textureRenderCalls++; },
    scheduleCanvasSceneRender: () => { immediateRenderCalls++; },
    fetch: async (url, options = {}) => {
      fetchLog.push({ url, cache: options.cache });
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise(resolve => setTimeout(resolve, 4));
      inFlight--;
      const parsed = new URL(url, "http://127.0.0.1:33200");
      const src = parsed.searchParams.get("source") || "";
      if (failOnceSources.has(src)) {
        failOnceSources.delete(src);
        return { ok: false, status: 403, headers: { get: () => "application/json" } };
      }
      return {
        ok: true,
        status: 200,
        headers: { get: (k) => (String(k).toLowerCase() === "content-type" ? "image/webp" : null) },
        blob: async () => ({ source: src }),
      };
    },
    createImageBitmap: async (input, opts) => {
      if (opts && opts.resizeWidth && opts.resizeHeight) {
        return {
          width: opts.resizeWidth,
          height: opts.resizeHeight,
          isThumb: true,
          closed: false,
          close() { this.closed = true; thumbClosed++; },
        };
      }
      return {
        width: 1440,
        height: 810,
        isFull: true,
        closed: false,
        close() { this.closed = true; fullClosed++; },
      };
    },
  };
  scope.globalThis = scope;
  vm.createContext(scope);
  vm.runInContext(visualsSrc, scope);

  const api = scope.CanvasNodeVisuals;
  assert.ok(api && typeof api.beginPosterFrame === "function");
  assert.equal(api.diagnostics().posterLimit, 512);
  assert.equal(api.diagnostics().posterPixelLimit, 48 * 1024 * 1024);

  const makeCtx = () => ({
    drawn: [],
    save() {}, restore() {}, beginPath() {}, rect() {}, clip() {}, arc() {},
    roundRect() {}, moveTo() {}, lineTo() {}, quadraticCurveTo() {}, closePath() {},
    fill() {}, stroke() {}, fillRect() {}, fillText() {}, translate() {}, scale() {},
    measureText: () => ({ width: 40 }),
    drawImage(img) { this.drawn.push(img); },
  });
  const geom = {
    outerBounds: { left: 0, top: 0, right: 320, bottom: 180 },
    contentBounds: { left: 0, top: 0, right: 320, bottom: 180 },
  };
  const paintVideo = (source) => {
    const ctx = makeCtx();
    api.paint(ctx, { renderer: "video", mediaSource: source, source }, geom, {});
    return ctx.drawn;
  };

  // 1. Render 45 visible video nodes in one scene frame (previously >10 caused cyclic eviction)
  const sources = Array.from({ length: 45 }, (_, i) => `/output/vid-${i}.mp4`);
  api.beginPosterFrame();
  sources.forEach(src => paintVideo(src));

  for (let i = 0; i < 60 && (api.diagnostics().posterJobs > 0 || api.diagnostics().posterQueue > 0); i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }

  const diag = api.diagnostics();
  assert.equal(diag.posterEntries, 45, "All 45 visible video posters must stay resident without eviction");
  assert.equal(fullClosed, 45, "All 45 full-resolution 1440px bitmaps must be closed right after downsampling");
  assert.equal(thumbClosed, 0, "Zero downsampled visible posters should be evicted");
  assert.equal(diag.posterPixels, 45 * 480 * 270, "Downsampled 480x270 posters should occupy 5.83M px instead of 52.5M px");
  assert.ok(maxInFlight >= 3 && maxInFlight <= 5, `HTTP poster concurrency should scale up to 5 (observed ${maxInFlight})`);
  assert.ok(textureRenderCalls > 0, "Poster ready should use batched scheduleCanvasSceneTextureRender");
  assert.equal(immediateRenderCalls, 0, "Poster ready should not bypass batching via scheduleCanvasSceneRender");
  assert.ok(fetchLog.every(item => item.cache !== "no-store"), "Initial poster GET should allow private browser HTTP cache");

  // 2. Subsequent frame hits every single one of the 45 visible posters with ZERO extra network fetches
  const fetchCountAfterLoad = fetchLog.length;
  api.beginPosterFrame();
  let drawnCount = 0;
  for (const src of sources) {
    const drawn = paintVideo(src);
    if (drawn.length === 1 && drawn[0].width === 480 && drawn[0].height === 270) drawnCount++;
  }
  assert.equal(drawnCount, 45, "All 45 visible videos must draw immediately on next frame without black flash");
  assert.equal(fetchLog.length, fetchCountAfterLoad, "No re-fetch should happen for resident visible posters");

  // 3. Unavailable cooldown: first 403 enters unavailable, immediate re-paint doesn't hammer, after 60s it recovers
  api.beginPosterFrame();
  paintVideo("/output/video-retry.mp4");
  for (let i = 0; i < 20 && api.diagnostics().posterJobs > 0; i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const fetchesAfterFail = fetchLog.length;
  paintVideo("/output/video-retry.mp4");
  assert.equal(fetchLog.length, fetchesAfterFail, "Unavailable poster should not retry before cooldown expires");

  fakeNow += 61_000;
  paintVideo("/output/video-retry.mp4");
  for (let i = 0; i < 20 && api.diagnostics().posterJobs > 0; i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const recovered = paintVideo("/output/video-retry.mp4");
  assert.equal(recovered.length, 1, "Poster should recover cleanly after 60s unavailable cooldown");

  // 4. Backend thumbnail-http-api.js returns private max-age=86400 for cached WebP posters and no-store otherwise
  const { createThumbnailHttpApi } = require("../host-sources/app/thumbnail-http-api.js");
  const webpBytes = Buffer.from("RIFFxxxxWEBPVP8 ", "ascii");
  let cachedBytes = webpBytes;
  const mockApi = createThumbnailHttpApi({
    thumbnailStore: {
      lookup: () => null,
      save: () => null,
      poster: () => ({ key: "k1", read: () => cachedBytes, save() {} }),
    },
    serverThumbnails: { ensure: async () => null },
    assertOutputMediaRead: async () => ({ resource: { refId: "ref-1", ownerUserId: "u1" } }),
    readBodyBuffer: async () => Buffer.alloc(0),
    registerSavedMedia: async () => null,
    sendJson: (res, status, payload, headers = {}) => {
      res.statusCode = status;
      res.headers = headers;
      res.body = payload;
    },
    sendError: (res, err) => {
      res.statusCode = err?.statusCode || 500;
      res.body = { error: err?.message || "err" };
    },
  });

  const hitRes = { writeHead(status, headers) { this.statusCode = status; this.headers = headers; }, end(buf) { this.body = buf; } };
  await mockApi.handle({
    method: "GET",
    url: "/api/image-thumbnails/poster?source=%2Foutput%2Fvid-0.mp4&ms=0&size=1440",
    headers: { host: "127.0.0.1:3199" },
    auth: { user: { id: "u1" } },
  }, hitRes);
  assert.equal(hitRes.statusCode, 200);
  assert.equal(hitRes.headers["Cache-Control"], "private, max-age=86400");
  assert.equal(hitRes.headers["Content-Type"], "image/webp");

  cachedBytes = null;
  const missRes = {};
  await mockApi.handle({
    method: "GET",
    url: "/api/image-thumbnails/poster?source=%2Foutput%2Fvid-0.mp4&ms=0&size=1440",
    headers: { host: "127.0.0.1:3199" },
    auth: { user: { id: "u1" } },
  }, missRes);
  assert.equal(missRes.statusCode, 200);
  assert.equal(missRes.headers["Cache-Control"], "private, no-store");
  assert.ok(missRes.body && missRes.body.id);

  const pendingRes = {};
  await mockApi.handle({
    method: "GET",
    url: "/api/image-thumbnails/poster?source=%2Foutput%2Fvid-0.mp4&ms=0&size=1440",
    headers: { host: "127.0.0.1:3199" },
    auth: { user: { id: "u1" } },
  }, pendingRes);
  assert.equal(pendingRes.statusCode, 202);
  assert.equal(pendingRes.headers["Cache-Control"], "private, no-store");
});
