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

test("canvas wires enforce single ownership across Scene/SVG, unify +48px Flora port geometry, stop 80/240 dropping, and invalidate scenePage across 30% zoom", async () => {
  const scriptSrc = fs.readFileSync(
    path.join(__dirname, "design-sources", "script-before-save-bridge.js"),
    "utf8",
  );
  const { CanvasViewportDataSource } = require("../host-sources/app/canvas-viewport-data-source.js");

  const extractFn = (name) => {
    const start = scriptSrc.indexOf(`function ${name}(`);
    assert.ok(start >= 0, `Expected function ${name} in script-before-save-bridge.js`);
    let parenDepth = 0;
    let paramsEnd = -1;
    for (let i = start + `function ${name}`.length; i < scriptSrc.length; i++) {
      if (scriptSrc[i] === "(") parenDepth++;
      else if (scriptSrc[i] === ")") {
        parenDepth--;
        if (parenDepth === 0) { paramsEnd = i; break; }
      }
    }
    assert.ok(paramsEnd > start, `Unbalanced params for ${name}`);
    let depth = 0;
    let bodyStart = -1;
    for (let i = paramsEnd + 1; i < scriptSrc.length; i++) {
      const ch = scriptSrc[i];
      if (ch === "{") {
        if (bodyStart < 0) bodyStart = i;
        depth++;
      } else if (ch === "}") {
        depth--;
        if (bodyStart >= 0 && depth === 0) return scriptSrc.slice(start, i + 1);
      }
    }
    throw new Error(`Unbalanced braces for ${name}`);
  };

  const extracted = [
    extractFn("getCanvasConnectionOwnerKey"),
    extractFn("resolveSceneWireEndpoint"),
    extractFn("getCanvasSvgOwnedConnectionKeys"),
    extractFn("getCanvasSceneConnectionSegments"),
    extractFn("isLocalCanvasSceneConnection"),
    extractFn("getVisibleCanvasConnections"),
  ].join("\n\n");

  const residentNodes = new Map();
  const makeNode = (id, kind, x, y, width = 300, height = 200) => ({ id: String(id), kind, x, y, width, height });
  residentNodes.set("gen-1", makeNode("gen-1", "image", 900, 300, 400, 400));
  for (let i = 1; i <= 6; i++) {
    residentNodes.set(`mat-${i}`, makeNode(`mat-${i}`, "upload", 100, i * 240, 260, 180));
  }
  const offscreenSource = makeNode("mat-far", "upload", -800, 300, 260, 180);

  let currentScale = 0.33;
  let selectedIds = new Set();
  let pendingOps = [];
  let connections = Array.from({ length: 6 }, (_, i) => ({
    from: `mat-${i + 1}`, to: "gen-1", fromPort: "output", toPort: "input",
  }));

  const resolveGeom = (node) => {
    const m = typeof node === "object" ? node : residentNodes.get(String(node));
    if (!m) return null;
    const offset = m.kind === "group" ? 0 : 48;
    return {
      outerBounds: {
        left: m.x,
        top: m.y + offset,
        right: m.x + m.width,
        bottom: m.y + offset + m.height,
      },
    };
  };

  const serverScenePage = {
    mode: "scene",
    localRepresentation: true,
    visualNodes: [
      ...[...residentNodes.values()].map(n => [n.id, n.kind, n.x, n.y, n.width, n.height, 1, ""]),
      [offscreenSource.id, offscreenSource.kind, offscreenSource.x, offscreenSource.y, offscreenSource.width, offscreenSource.height, 1, ""],
    ],
    // Simulate legacy server coordinates (without +48 offset) to verify client realigns them cleanly!
    visualConnections: [
      ...Array.from({ length: 6 }, (_, i) => [360, (i + 1) * 240 + 90, 900, 500]).flat(),
      -540, 390, 900, 500,
    ],
    visualConnectionNodes: [
      ...Array.from({ length: 6 }, (_, i) => [`mat-${i + 1}`, "gen-1", "output", "input"]),
      ["mat-far", "gen-1", "output", "input"],
    ],
  };

  const scope = {
    Number, String, Boolean, Array, Map, Set, Math, Object, Infinity,
    document: { querySelector: () => ({ clientWidth: 1600, clientHeight: 1000 }) },
    window: {
      CanvasVirtualizationRules: {
        getViewportCanvasRect: () => ({ left: -2000, top: -2000, right: 4000, bottom: 4000 }),
        getConnectionBounds: (a, b) => ({
          left: Math.min(a.x, b.x), top: Math.min(a.y, b.y),
          right: Math.max(a.x, b.x), bottom: Math.max(a.y, b.y),
        }),
        rectsIntersect: () => true,
      },
    },
    CanvasConnectionRules: {
      connectionKey: (item) => `${item.from}:${item.fromPort || "output"}->${item.to}:${item.toPort || "input"}`,
    },
    canvasRepresentation: { enabled: () => true },
    canvasPagedStore: {
      scenePage: serverScenePage,
      getPendingOperations: () => pendingOps,
    },
    canvasVirtualStore: {
      has: (id) => residentNodes.has(String(id)),
      get: (id) => residentNodes.get(String(id)) || null,
    },
    canvasState: {
      get scale() { return currentScale; },
      get connections() { return connections; },
      get selectedIds() { return selectedIds; },
      selectionDragging: false,
      selectedSceneItems: new Map(),
      x: 0, y: 0,
    },
    getCachedCanvasViewportSize: () => ({ width: 1600, height: 1000 }),
    getCanvasNode: () => null,
    resolveNodeVisualGeometry: resolveGeom,
    getCanvasConnectionPortPoint: (id, port) => {
      const b = resolveGeom(id)?.outerBounds;
      if (!b) return null;
      return { x: port === "output" ? b.right : b.left, y: (b.top + b.bottom) / 2 };
    },
    clampCanvasWireEndpoint: (pt) => pt,
    getCanvasConnectionCommands: () => [],
  };
  vm.createContext(scope);
  vm.runInContext(extracted, scope);

  // 1. At 33% zoom with cached server scenePage: SVG owns all 6 resident wires; Scene ONLY draws the 1 non-resident wire (ZERO double wires!)
  currentScale = 0.33;
  const svgAt33 = scope.getVisibleCanvasConnections();
  const sceneAt33 = scope.getCanvasSceneConnectionSegments(serverScenePage);
  assert.equal(svgAt33.length, 6, "SVG should render all 6 resident wires at 33% zoom");
  assert.equal(sceneAt33.length, 4, "Scene should ONLY emit the 1 non-resident wire (4 coords), zero duplicates of SVG-owned wires");
  // Verify the non-resident wire's endpoints match Flora +48px port center!
  assert.equal(sceneAt33[0], -540);
  assert.equal(sceneAt33[1], 300 + 48 + 90);
  assert.equal(sceneAt33[2], 900);
  assert.equal(sceneAt33[3], 300 + 48 + 200);

  // 2. At 15% zoom with 300+ connections and 1 selected node:
  //    - Unselected edges move strictly to Scene Canvas (ZERO 80/240 dropping!)
  //    - Selected node's edges stay strictly on SVG (zero duplicates!)
  currentScale = 0.15;
  selectedIds = new Set(["mat-1"]);
  const bulkConnections = [];
  const bulkEndpoints = [];
  const bulkSegments = [];
  for (let i = 1; i <= 320; i++) {
    const id = `bulk-${i}`;
    residentNodes.set(id, makeNode(id, "upload", 0, i * 10, 200, 100));
    bulkConnections.push({ from: id, to: "gen-1", fromPort: "output", toPort: "input" });
    bulkEndpoints.push([id, "gen-1", "output", "input"]);
    bulkSegments.push(200, i * 10 + 50, 900, 500);
  }
  connections = [
    { from: "mat-1", to: "gen-1", fromPort: "output", toPort: "input" },
    ...bulkConnections,
  ];
  const bigScenePage = {
    mode: "scene",
    localRepresentation: true,
    visualNodes: [...residentNodes.values()].map(n => [n.id, n.kind, n.x, n.y, n.width, n.height, 1, ""]),
    visualConnections: [360, 330, 900, 500, ...bulkSegments],
    visualConnectionNodes: [["mat-1", "gen-1", "output", "input"], ...bulkEndpoints],
  };
  const svgAt15 = scope.getVisibleCanvasConnections();
  const sceneAt15 = scope.getCanvasSceneConnectionSegments(bigScenePage);
  assert.equal(svgAt15.length, 1, "Only selected node's wire stays on SVG at 15% zoom");
  assert.equal(sceneAt15.length, 320 * 4, "All 320 unselected wires render in full on Scene Canvas (no 80/240 drop, no duplicate of mat-1)");
  // Verify Scene wire Y matches Flora +48px midpoint for bulk-1
  assert.equal(sceneAt15[1], 10 + 48 + 50);

  // 3. Pending delete hides deleted edge immediately; pending upsert & live collaborator edge appear immediately!
  pendingOps = [
    { type: "connection.delete", before: { from: "bulk-2", to: "gen-1", fromPort: "output", toPort: "input" } },
    { type: "connection.upsert", after: { from: "mat-2", to: "gen-1", fromPort: "output", toPort: "input" } },
  ];
  connections.push({ from: "mat-3", to: "gen-1", fromPort: "output", toPort: "input" });
  const sceneWithPending = scope.getCanvasSceneConnectionSegments(bigScenePage);
  // 320 - 1 (deleted bulk-2) + 1 (pending upsert mat-2) + 1 (live collab mat-3) = 321 edges
  assert.equal(sceneWithPending.length, 321 * 4);

  // 4. CanvasViewportDataSource.canReuse() invalidates scenePage when crossing 0.30 interactive threshold
  const store = { boardRevision: 10, scenePage: { mode: "scene" }, lodPage: null };
  const ds = new CanvasViewportDataSource({
    fetchImpl: async () => ({ ok: true, json: async () => ({}) }),
    store,
    getBoardId: () => "board-1",
  });
  ds.lastFulfilled = {
    boardId: "board-1",
    rect: { left: -1000, top: -1000, right: 3000, bottom: 3000 },
    scale: 0.2,
    boardRevision: 10,
    mode: "scene",
  };
  assert.equal(ds.canReuse("board-1", { left: 0, top: 0, right: 1000, bottom: 800 }, 0.25), true);
  assert.equal(ds.canReuse("board-1", { left: 0, top: 0, right: 1000, bottom: 800 }, 0.33), false);

  // 5. Backend canvas-db-worker.js writes & backfills Flora +48px connection_geometry (group stays +0px)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bendo-wire-geom-"));
  const harness = makeHttpHarness(tmpDir);
  const dbPath = path.join(tmpDir, "canvas.db");
  const runtimeDir = path.join(tmpDir, "app");
  try {
    await harness.repository.ready();
    const created = await harness.invoke("POST", "/api/canvas/boards", "user-a", { id: "b-wire", title: "Wire Geom" });
    assert.equal(created.status, 201);
    const applied = await harness.invoke("POST", "/api/canvas/boards/b-wire/operations", "user-a", {
      baseRevision: 0,
      clientId: "client-a",
      operations: [
        { operationId: "op-n1", type: "node.upsert", entityId: "n-img", after: { id: "n-img", kind: "upload", x: 100, y: 200, width: 300, height: 180 } },
        { operationId: "op-n2", type: "node.upsert", entityId: "n-gen", after: { id: "n-gen", kind: "image", x: 600, y: 200, width: 400, height: 400 } },
        { operationId: "op-n3", type: "node.upsert", entityId: "n-grp", after: { id: "n-grp", kind: "group", x: 100, y: 800, width: 500, height: 300 } },
        { operationId: "op-c1", type: "connection.upsert", entityId: "n-img:output->n-gen:input", after: { from: "n-img", to: "n-gen", fromPort: "output", toPort: "input" } },
        { operationId: "op-c2", type: "connection.upsert", entityId: "n-grp:output->n-gen:input", after: { from: "n-grp", to: "n-gen", fromPort: "output", toPort: "input" } },
      ],
    });
    assert.equal(applied.status, 200);
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(dbPath);
    const rows = db.prepare(`
      SELECT c.from_id, g.from_x, g.from_y, g.to_x, g.to_y
        FROM connections c JOIN connection_geometry g ON g.connection_pk = c.pk
       ORDER BY c.from_id
    `).all();
    const imgEdge = rows.find(r => r.from_id === "n-img");
    const grpEdge = rows.find(r => r.from_id === "n-grp");
    assert.equal(imgEdge.from_y, 200 + 48 + 90);
    assert.equal(imgEdge.to_y, 200 + 48 + 200);
    assert.equal(grpEdge.from_y, 800 + 0 + 150);
    assert.equal(grpEdge.to_y, 200 + 48 + 200);

    // Corrupt geometry back to legacy pre-4.1.5 values (missing +48) and verify startup backfill heals them!
    db.prepare("UPDATE connection_geometry SET from_y = from_y - 48, to_y = to_y - 48 WHERE connection_pk IN (SELECT pk FROM connections WHERE from_id = 'n-img')").run();
    db.close();
    await harness.repository.close();

    const { createCanvasRepository } = require(path.join(runtimeDir, "canvas-repository.js"));
    const repo2 = createCanvasRepository({ dbPath, workerPath: path.join(runtimeDir, "canvas-db-worker.js") });
    try {
      await repo2.ready();
      const db2 = new DatabaseSync(dbPath, { readOnly: true });
      const healed = db2.prepare(`
        SELECT c.from_id, g.from_y, g.to_y
          FROM connections c JOIN connection_geometry g ON g.connection_pk = c.pk
         WHERE c.from_id = 'n-img'
      `).get();
      db2.close();
      assert.equal(healed.from_y, 200 + 48 + 90);
      assert.equal(healed.to_y, 200 + 48 + 200);
    } finally {
      await repo2.close();
    }
  } finally {
    await harness.repository.close().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("image generation errors never misclassify refunded quota as balance exhausted and produce concise <=10 char Chinese messages with hover detail", () => {
  const { isBalanceExhaustedMessage, isQuotaRejection } = require("../host-sources/app/provider-response-errors.js");
  const { classifyProviderUsageError } = require("../host-sources/app/provider-telemetry-service.js");
  const { classifyAgentRouteError } = require("../host-sources/app/canvas-agent-router.js");
  const modelTestUi = loadCjsFromDesignSources("host-sources/app/model-test-ui.js", { "./provider-test-result": {} });

  const refundBusyMsg = "This model couldn't complete your request right now. Please try again in a few minutes. Any deducted quota has been refunded automatically.";

  // 1. Strict balance check across backend modules
  assert.equal(isBalanceExhaustedMessage(refundBusyMsg, 503), false);
  assert.equal(isBalanceExhaustedMessage(refundBusyMsg, 500), false);
  assert.equal(isBalanceExhaustedMessage("请求失败，已自动退还本次额度，请稍后重试", 500), false);
  assert.equal(isBalanceExhaustedMessage("Insufficient user quota remaining", 400), true);
  assert.equal(isBalanceExhaustedMessage("You exceeded your current quota, please check billing", 429), true);
  assert.equal(isBalanceExhaustedMessage("账户余额不足，请充值", 400), true);
  assert.equal(isBalanceExhaustedMessage("payment required", 402), true);
  assert.equal(isQuotaRejection(400, { error: { message: refundBusyMsg } }), false);
  assert.equal(isQuotaRejection(402, { error: { message: "payment required" } }), true);

  assert.notEqual(classifyProviderUsageError(refundBusyMsg, 503), "balance");
  assert.equal(classifyProviderUsageError("Insufficient balance on account", 400), "balance");
  assert.notEqual(classifyAgentRouteError({ message: refundBusyMsg, httpStatus: 503 }), "balance");
  assert.equal(classifyAgentRouteError({ message: "余额不足", httpStatus: 400 }), "balance");
  assert.doesNotMatch(modelTestUi.errorGuidance(refundBusyMsg), /余额|额度/);
  assert.match(modelTestUi.errorGuidance("insufficient quota"), /余额|额度/);

  // 2. Frontend script-before-save-bridge.js concise classification & hover detail
  const scriptSrc = fs.readFileSync(
    path.join(__dirname, "design-sources", "script-before-save-bridge.js"),
    "utf8",
  );
  const composerSrc = fs.readFileSync(
    path.join(__dirname, "design-sources", "flora-generator-composer.js"),
    "utf8",
  );
  const agentUiSrc = fs.readFileSync(
    path.join(__dirname, "..", "host-sources", "app", "canvas-agent-ui.js"),
    "utf8",
  );

  // Confirm no legacy bare quota regex remains in canvas-agent-ui.js
  assert.doesNotMatch(agentUiSrc, /\/balance\|quota\|credit\|billing/);
  // Confirm composer forwards native.title to state.status.title
  assert.match(composerSrc, /state\.status\.title\s*=\s*tooltip/);

  const extractFn = (name) => {
    const start = scriptSrc.indexOf(`function ${name}(`);
    assert.ok(start >= 0, `Expected function ${name}`);
    let parenDepth = 0;
    let paramsEnd = -1;
    for (let i = start + `function ${name}`.length; i < scriptSrc.length; i++) {
      if (scriptSrc[i] === "(") parenDepth++;
      else if (scriptSrc[i] === ")") {
        parenDepth--;
        if (parenDepth === 0) { paramsEnd = i; break; }
      }
    }
    let depth = 0;
    let bodyStart = -1;
    for (let i = paramsEnd + 1; i < scriptSrc.length; i++) {
      if (scriptSrc[i] === "{") { if (bodyStart < 0) bodyStart = i; depth++; }
      else if (scriptSrc[i] === "}") { depth--; if (bodyStart >= 0 && depth === 0) return scriptSrc.slice(start, i + 1); }
    }
    throw new Error(`Unbalanced braces for ${name}`);
  };

  const blockStart = scriptSrc.indexOf("function sanitizeCanvasImageGenerationErrorDetail(");
  const blockEnd = scriptSrc.indexOf("\nasync function createNewCanvasBoard(", blockStart);
  assert.ok(blockStart >= 0 && blockEnd > blockStart);
  const statusStart = scriptSrc.indexOf("function canvasNodeStatusState(");
  const statusEnd = scriptSrc.indexOf("\n}\n", statusStart) + 3;
  assert.ok(statusStart >= 0 && statusEnd > statusStart);
  const combined = `${scriptSrc.slice(blockStart, blockEnd)}\n\n${scriptSrc.slice(statusStart, statusEnd)}`;
  const scope = { String, Number, Boolean, Array, Object, RegExp, Date, Map, window: {} };
  vm.createContext(scope);
  vm.runInContext(combined, scope);

  const cases = [
    [{ message: refundBusyMsg, httpStatus: 503, requestId: "req_123" }, "image_api_temporarily_busy", "模型繁忙，请稍后重试"],
    [{ message: "payment required", httpStatus: 402 }, "image_api_balance_failed", "接口余额不足"],
    [{ message: "You exceeded your current quota" }, "image_api_balance_failed", "接口余额不足"],
    [{ message: "content blocked by safety policy" }, "image_api_safety_blocked", "内容触发安全拦截"],
    [{ message: "Too many requests", httpStatus: 429 }, "image_api_rate_limited", "请求频繁，请稍后重试"],
    [{ message: "Request timed out", httpStatus: 504 }, "generation_timeout", "生成超时，请稍后重试"],
    [{ message: "Invalid API key", httpStatus: 401 }, "image_api_auth_failed", "接口密钥或权限异常"],
    [{ message: "invalid size", code: "IMAGE_SIZE_NOT_SUPPORTED" }, "request_parameters_unsupported", "参数或分辨率不支持"],
    [{ message: "model_not_found: foo" }, "image_api_upstream_rejected", "所选模型暂不可用"],
    [{ message: "Failed to fetch" }, "image_service_connection_failed", "网络连接失败"],
    [{ message: "Internal error", httpStatus: 502 }, "image_api_server_error", "生图服务临时异常"],
    [{ message: "sync failed", code: "image_sync_failed" }, "image_sync_failed", "下载失败，可点恢复"],
    [{ message: "empty-image-response" }, "empty_image_response", "未返回图，请重试"],
    [{ message: "unknown", code: "image_job_result_unknown" }, "generation_timeout", "状态待确认，请核对"],
    [{ message: "something unexpected" }, "generation_failed", "生成失败，请稍后重试"],
  ];

  for (const [input, expectedCode, expectedError] of cases) {
    const result = scope.getSafeCanvasImageGenerationError(input);
    assert.equal(result.code, expectedCode, `Unexpected code for ${JSON.stringify(input)}`);
    assert.equal(result.error, expectedError, `Unexpected error for ${JSON.stringify(input)}`);
    assert.ok(result.error.length <= 10, `Error text exceeds 10 chars: ${result.error}`);
    assert.equal(scope.canvasNodeStatusState(result.error), "failed", `Expected failed state for ${result.error}`);
  }

  // Hover detail preserves raw English message & Request ID without polluting node text
  const busyRes = scope.getSafeCanvasImageGenerationError({ message: refundBusyMsg, httpStatus: 503, requestId: "req_abc99" });
  const hoverTitle = scope.formatCanvasImageErrorTitle(busyRes);
  assert.match(hoverTitle, /模型繁忙，请稍后重试/);
  assert.match(hoverTitle, /Any deducted quota has been refunded automatically/);
  assert.match(hoverTitle, /Request ID: req_abc99/);
});

test("diagnostics export ZIP redacts secrets/prompts, client-log persists renderer errors, telemetry prunes old buckets, and node diagnostic copy formats cleanly", async () => {
  const zlib = require("node:zlib");
  const { createSystemHttpApi, sanitizeDiagnosticText } = require("../host-sources/app/system-http-api.js");
  const { createProviderTelemetryService } = require("../host-sources/app/provider-telemetry-service.js");
  const { createImageJobManager } = require("../host-sources/app/image-job-manager.js");

  // 1. Secret sanitization checks
  const leaked = "Authorization: Bearer eyJhbGciOi.secret.token api_key=sk-secret-key-1234567890 https://admin:pass123@api.apimart.ai/v1";
  const cleaned = sanitizeDiagnosticText(leaked);
  assert.doesNotMatch(cleaned, /eyJhbGciOi|sk-secret-key-1234567890|pass123/);

  // 2. End-to-end client-log + ZIP export with seeded secret & commercial prompt
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bendo-diag-export-"));
  try {
    const logDir = path.join(tmpDir, ".logs");
    fs.mkdirSync(logDir, { recursive: true });
    fs.writeFileSync(path.join(tmpDir, ".env"), "OPENAI_API_KEY=sk-top-secret-env-99999999\n");
    fs.writeFileSync(path.join(logDir, "runtime-service.stderr.log"), "2026-12-23 Error calling Bearer sk-top-secret-stderr-88888888 timeout\n");
    fs.writeFileSync(path.join(logDir, "runtime-service.stdout.log"), "Server ready on 3199\n");
    fs.writeFileSync(path.join(logDir, "runtime-diagnostics.json"), JSON.stringify({ pid: 1234, activeRuntime: "4.1.4-win-x64", apiKey: "sk-must-not-leak-77777777" }));
    fs.writeFileSync(path.join(tmpDir, "image-jobs.json"), JSON.stringify({
      version: 1,
      jobs: {
        imgjob_1: {
          id: "imgjob_1",
          state: "failed",
          ownerUserId: "u-admin",
          model: "gemini-nano-banana-3",
          prompt: "TOP_SECRET_COMMERCIAL_PROMPT_DO_NOT_EXPORT",
          remoteTask: { protocol: "apimart", taskId: "task_01abc", providerId: "p1", modelId: "gemini-nano-banana-3", baseUrl: "https://api.apimart.ai/v1" },
          httpStatus: 503,
          requestId: "req_99xyz",
          code: "UPSTREAM_TASK_FAILED",
          error: "Model overloaded with key sk-must-not-leak-66666666",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      },
    }));

    // Seed provider-runtime-history.json with both recent and expired (>7d) entries across active & stale providers
    const historyFile = path.join(tmpDir, "provider-runtime-history.json");
    const telemetry = createProviderTelemetryService({
      filePath: historyFile,
      fs,
      providerStore: { listInternal: () => [] },
    });
    const oldDate = new Date(Date.now() - 20 * 24 * 3600 * 1000).toISOString();
    const recentDate = new Date().toISOString();
    fs.writeFileSync(historyFile, JSON.stringify({
      providers: {
        "stale-provider": [{ providerId: "stale-provider", baseUrl: "https://stale.example/v1", state: "offline", checkedAt: oldDate }],
        "p1": [{ providerId: "p1", baseUrl: "https://api.apimart.ai/v1", state: "healthy", checkedAt: recentDate }],
      },
      usage: {
        "p1": [
          { providerId: "p1", kind: "image", model: "gemini-nano-banana-3", success: false, latencyMs: 1200, httpStatus: 503, errorCategory: "server", checkedAt: recentDate },
          { providerId: "p1", kind: "image", model: "gemini-nano-banana-3", success: true, latencyMs: 800, httpStatus: 200, errorCategory: "", checkedAt: recentDate },
        ],
      },
    }));
    telemetry.recordUsageEvent({ id: "p1", baseUrl: "https://api.apimart.ai/v1" }, { kind: "image", model: "gemini-nano-banana-3", success: true, latencyMs: 600, httpStatus: 200 });
    const pruned = JSON.parse(fs.readFileSync(historyFile, "utf8"));
    assert.equal(pruned.providers["stale-provider"], undefined, "Expired inactive provider bucket must be pruned");

    const api = createSystemHttpApi({
      dataDir: tmpDir,
      port: 3199,
      version: "4.1.5",
      getLanUrls: () => ["http://192.168.1.8:3199"],
      getAuthContext: async (req) => ({ user: req.auth?.user || null }),
      publicUser: (u) => u,
      getAuthDisabledUser: () => ({ id: "u-admin", role: "superadmin" }),
      systemDb: { quickCheck: () => ({ ok: true, result: "ok" }) },
      requireSuperAdmin: async () => ({ user: { id: "u-admin", role: "superadmin" } }),
      backupService: { listSnapshots: () => [], createSnapshot: () => ({ path: "snap" }) },
      readJson: async (req) => req.body || {},
      sendJson: (res, status, body) => { res.statusCode = status; res.body = body; },
      appendAudit: () => {},
    });

    // POST /api/system/client-log
    const logRes = {};
    await api.handle({
      method: "POST",
      url: "/api/system/client-log",
      headers: { host: "127.0.0.1:3199" },
      auth: { user: { id: "u-admin", role: "superadmin" } },
      body: { events: [{ kind: "error", message: "ReferenceError: next is not defined sk-client-secret-55555555", stack: "at script.js:12", boardNodeCount: 512, scale: 0.33, count: 3 }] },
    }, logRes);
    assert.equal(logRes.statusCode, 200);
    assert.equal(logRes.body.written, 1);

    // GET /api/system/diagnostics/export?hours=24
    const zipRes = { writeHead(s, h) { this.statusCode = s; this.headers = h; }, end(b) { this.buffer = b; } };
    await api.handle({
      method: "GET",
      url: "/api/system/diagnostics/export?hours=24",
      headers: { host: "127.0.0.1:3199" },
      auth: { user: { id: "u-admin", role: "superadmin" } },
    }, zipRes);
    assert.equal(zipRes.statusCode, 200);
    assert.equal(zipRes.headers["Content-Type"], "application/zip");
    assert.ok(Buffer.isBuffer(zipRes.buffer) && zipRes.buffer.length > 200 && zipRes.buffer.length < 500 * 1024);

    // Parse PKZIP local entries & inflate each file to verify contents & zero secret/prompt leakage
    const extracted = {};
    let pos = 0;
    while (pos + 30 <= zipRes.buffer.length && zipRes.buffer.readUInt32LE(pos) === 0x04034b50) {
      const compSize = zipRes.buffer.readUInt32LE(pos + 18);
      const nameLen = zipRes.buffer.readUInt16LE(pos + 26);
      const extraLen = zipRes.buffer.readUInt16LE(pos + 28);
      const name = zipRes.buffer.subarray(pos + 30, pos + 30 + nameLen).toString("utf8");
      const dataStart = pos + 30 + nameLen + extraLen;
      const inflated = zlib.inflateRawSync(zipRes.buffer.subarray(dataStart, dataStart + compSize)).toString("utf8");
      extracted[name] = inflated;
      pos = dataStart + compSize;
    }

    for (const requiredFile of [
      "summary.json",
      "service-stderr-tail.log",
      "service-stdout-tail.log",
      "runtime-diagnostics.json",
      "renderer-errors.jsonl",
      "recent-failed-jobs.json",
      "provider-health-24h.json",
    ]) {
      assert.ok(Object.hasOwn(extracted, requiredFile), `Missing ${requiredFile} in diagnostic ZIP`);
    }
    const allText = Object.values(extracted).join("\n");
    assert.doesNotMatch(allText, /sk-top-secret|sk-must-not-leak|sk-client-secret|TOP_SECRET_COMMERCIAL_PROMPT/);
    const failedJobs = JSON.parse(extracted["recent-failed-jobs.json"]).jobs;
    assert.equal(failedJobs.length, 1);
    assert.equal(failedJobs[0].upstreamTaskId, "task_01abc");
    assert.equal(failedJobs[0].providerHost, "api.apimart.ai");
    assert.equal(failedJobs[0].requestId, "req_99xyz");

    // 3. Verify image-job-manager persists upstreamTaskId + providerHost + httpStatus on failure
    const jobFile = path.join(tmpDir, "jobs-test.json");
    const manager = createImageJobManager({
      filePath: jobFile,
      execute: async (_payload, ctx) => {
        ctx.report("running", { remoteTask: { protocol: "apimart", taskId: "task_999", providerId: "p1", modelId: "gemini-nano-banana-3", baseUrl: "https://api.apimart.ai/v1" } });
        throw Object.assign(new Error("Model overloaded"), { code: "UPSTREAM_TASK_FAILED", httpStatus: 503, requestId: "req_test1", upstreamTaskId: "task_999" });
      },
    });
    const createdJob = manager.create({ model: "gemini-nano-banana-3" }, { boardId: "b1", nodeId: "n1", ownerUserId: "u1" });
    await new Promise(resolve => setTimeout(resolve, 40));
    const finished = manager.get(createdJob.id);
    assert.equal(finished.state, "failed");
    assert.equal(finished.httpStatus, 503);
    assert.equal(finished.requestId, "req_test1");
    assert.equal(finished.upstreamTaskId, "task_999");
    assert.equal(finished.providerHost, "api.apimart.ai");

    // 4. Verify frontend formatCanvasDiagnosticCopyText template
    const scriptSrc = fs.readFileSync(path.join(__dirname, "design-sources", "script-before-save-bridge.js"), "utf8");
    const blockStart = scriptSrc.indexOf("function sanitizeCanvasImageGenerationErrorDetail(");
    const blockEnd = scriptSrc.indexOf("\nasync function createNewCanvasBoard(", blockStart);
    const scope = { String, Number, Boolean, Array, Object, RegExp, Date, Map, window: { __BENDO_VERSION__: "4.1.5-win-x64", addEventListener() {}, setTimeout() {} } };
    vm.createContext(scope);
    vm.runInContext(scriptSrc.slice(blockStart, blockEnd), scope);
    const safeErr = scope.getSafeCanvasImageGenerationError(
      { message: "This model couldn't complete your request right now. key sk-secret-12345678", httpStatus: 503, requestId: "req_99xyz", upstreamTaskId: "task_01abc", providerHost: "api.apimart.ai" },
      "generation_failed",
      { model: "gemini-nano-banana-3", jobId: "imgjob_123" },
    );
    const copiedText = scope.formatCanvasDiagnosticCopyText(safeErr.diagnostic);
    assert.match(copiedText, /\[BenDo 诊断信息\]/);
    assert.match(copiedText, /版本: 4\.1\.5-win-x64/);
    assert.match(copiedText, /模型: gemini-nano-banana-3 \(api\.apimart\.ai\)/);
    assert.match(copiedText, /任务ID: imgjob_123/);
    assert.match(copiedText, /上游ID: task_01abc \/ req_99xyz/);
    assert.match(copiedText, /状态码: 503 \(image_api_temporarily_busy\)/);
    assert.match(copiedText, /摘要: 模型繁忙，请稍后重试/);
    assert.doesNotMatch(copiedText, /sk-secret-12345678/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("custom image model resolutions validate strictly, propagate resolutionsExplicit, unlock separate resolution picker, and render dynamic 0.5K/1K/2K/4K/8K tiers on canvas", () => {
  const { createImageModelRules } = require("../host-sources/app/image-model-rules.js");
  const imageResolutionRules = require("../host-sources/app/image-resolution-rules.js");
  const { catalogImagePresentation } = require("../host-sources/app/provider-catalog-service.js");
  const rules = createImageModelRules();

  // 1. Platform recognition & canonical normalization (rejects 0 / 0K / 1024x1024)
  assert.equal(rules.inferImagePlatform("zhenzhen-image-nb-3-lowprice"), "google");
  assert.deepEqual(
    rules.catalogImageResolutions({ id: "custom-openai-img", resolutions: ["8K", "0", "0K", "0.5K", "2K", "1", "4k", "abc"] }),
    ["512", "1", "2", "4", "8"],
  );

  // 2. Catalog presentation exposes resolutionsExplicit + full custom resolutions
  const presentation = catalogImagePresentation(
    {
      id: "custom:p1:test",
      modelId: "my-custom-openai-img",
      providerProtocol: "openai",
      providerHost: "api.example.com",
      modelProtocol: "openai",
      resolutions: ["1", "2", "4", "8"],
      resolutionsExplicit: true,
    },
    {
      catalogImageResolutions: rules.catalogImageResolutions,
      catalogImagePlatform: (m) => rules.inferImagePlatform(m.modelId || m.id),
      normalizeJimengImageFamily: rules.normalizeJimengImageFamily,
      normalizeImageModelFamily: rules.normalizeImageModelFamily,
    },
  );
  assert.equal(presentation.resolutionsExplicit, true);
  assert.deepEqual(presentation.resolutions, ["1", "2", "4", "8"]);

  // 3. Compatibility accepts auto + 2K/8K on OpenAI model when resolutionsExplicit is true
  const compatAuto2k = imageResolutionRules.getCompatibility({
    platform: "openai",
    providerProtocol: "openai",
    providerHost: "api.seedance.nz",
    ratio: "auto",
    resolution: "2",
    configuredResolutions: ["1", "2", "4", "8"],
    resolutionsExplicit: true,
  });
  assert.equal(compatAuto2k.supported, true);
  assert.equal(compatAuto2k.level, "2");

  const compatAuto8k = imageResolutionRules.getCompatibility({
    platform: "openai",
    providerProtocol: "openai",
    providerHost: "api.seedance.nz",
    ratio: "auto",
    resolution: "8",
    configuredResolutions: ["1", "2", "4", "8"],
    resolutionsExplicit: true,
  });
  assert.equal(compatAuto8k.supported, true);
  assert.equal(compatAuto8k.level, "8");

  const compatUnconfigured = imageResolutionRules.getCompatibility({
    platform: "openai",
    providerProtocol: "openai",
    providerHost: "api.seedance.nz",
    ratio: "auto",
    resolution: "512",
    configuredResolutions: ["1", "2", "4", "8"],
    resolutionsExplicit: true,
  });
  assert.equal(compatUnconfigured.supported, false);

  // 4. Canvas script supportsSeparateImageResolution + dynamic tiers & flora-generator-parameters does NOT strip 8K/512
  const scriptSrc = fs.readFileSync(path.join(__dirname, "design-sources", "script-before-save-bridge.js"), "utf8");
  const paramsSrc = fs.readFileSync(path.join(__dirname, "design-sources", "flora-generator-parameters.js"), "utf8");
  assert.doesNotMatch(paramsSrc, /\["1",\s*"2",\s*"4"\]\.includes\(option\.value\)/);

  const extractFn = (name) => {
    const start = scriptSrc.indexOf(`function ${name}(`);
    assert.ok(start >= 0, `Expected ${name}`);
    let paren = 0, pEnd = -1;
    for (let i = start + `function ${name}`.length; i < scriptSrc.length; i++) {
      if (scriptSrc[i] === "(") paren++;
      else if (scriptSrc[i] === ")") { paren--; if (paren === 0) { pEnd = i; break; } }
    }
    let depth = 0, bStart = -1;
    for (let i = pEnd + 1; i < scriptSrc.length; i++) {
      if (scriptSrc[i] === "{") { if (bStart < 0) bStart = i; depth++; }
      else if (scriptSrc[i] === "}") { depth--; if (bStart >= 0 && depth === 0) return scriptSrc.slice(start, i + 1); }
    }
    throw new Error(`Unbalanced ${name}`);
  };

  const combined = [
    extractFn("supportsSeparateImageResolution"),
    extractFn("usesCanvasImageResolutionTiers"),
    extractFn("fillCanvasNodeResolutionSelect"),
    extractFn("normalizeImageResolutionValue"),
    extractFn("sortImageResolutionValues"),
    extractFn("formatImageResolutionLabel"),
  ].join("\n\n");

  const fakeCatalog = {
    "my-custom-openai-img": {
      id: "my-custom-openai-img",
      platform: "openai",
      resolutions: ["512", "1", "2", "4", "8"],
      resolutionsExplicit: true,
    },
  };
  const fakeOptions = [];
  const fakeSelect = {
    dataset: {},
    value: "",
    closest: () => ({ classList: { contains: (c) => c === "canvas-node-api" }, dataset: { canvasModel: "my-custom-openai-img" } }),
    replaceChildren(...items) { fakeOptions.length = 0; fakeOptions.push(...items); },
    add(item) { fakeOptions.push(item); },
  };
  const scope = {
    Array, Set, String, Number, Boolean,
    Option: function (text, value) { return { text, value }; },
    ImageResolutionRules: imageResolutionRules,
    imageModelInput: { value: "my-custom-openai-img" },
    getCanvasImageCatalogModel: (m) => fakeCatalog[m] || {},
    getImageModelPlatform: (m) => fakeCatalog[m]?.platform || "openai",
    isApimartImageTransportModel: () => false,
    isGptImage2LikeModel: () => false,
    rememberConcreteImageResolution: () => {},
  };
  vm.createContext(scope);
  vm.runInContext(combined, scope);

  assert.equal(scope.supportsSeparateImageResolution("my-custom-openai-img"), true);
  scope.fillCanvasNodeResolutionSelect(fakeSelect, "8", "my-custom-openai-img", "auto", "auto");
  assert.deepEqual(fakeOptions.map(o => o.value), ["512", "1", "2", "4", "8"]);
  assert.equal(fakeSelect.value, "8");
});

test("V4.1.6: nb-3 family defaults without 0.5K, resolutionsExplicit prevents resurrection, and candidates expose resolutionsExplicit", () => {
  const { createImageModelRules } = require(path.join(root, "host-sources/app/image-model-rules.js"));
  const { createProviderCatalogHttpApi } = require(path.join(root, "host-sources/app/provider-catalog-http-api.js"));
  const rules = createImageModelRules();

  assert.equal(rules.normalizeImageModelFamily("", "zhenzhen-image-nb-3-lowprice"), "gemini-3-pro-image");
  assert.equal(rules.normalizeImageModelFamily("", "zhenzhen-image-nb-3"), "gemini-3-pro-image");
  assert.equal(rules.normalizeImageModelFamily("", "gemini-nano-banana-3"), "gemini-3-pro-image");
  assert.deepEqual(rules.defaultImageResolutionsForModel("zhenzhen-image-nb-3-lowprice"), ["1", "2", "4"]);
  assert.deepEqual(rules.defaultImageResolutionsForModel("gemini-3.1-flash-image"), ["512", "1", "2", "4"]);

  assert.deepEqual(
    rules.catalogImageResolutions({ modelId: "gemini-3.1-flash-image", resolutions: [], resolutionsExplicit: true }),
    [],
    "Explicit empty resolutions must not resurrect 0.5K/1K/2K/4K defaults",
  );
  assert.deepEqual(
    rules.catalogImageResolutions({ modelId: "gemini-3.1-flash-image", resolutions: ["1", "2", "4"], resolutionsExplicit: true }),
    ["1", "2", "4"],
  );

  let sentPayload = null;
  const api = createProviderCatalogHttpApi({
    getPublicProviderModelCatalog: () => ({
      models: [{
        id: "p1::zhenzhen-image-nb-3-lowprice",
        providerId: "p1",
        providerName: "Seedance",
        providerProtocol: "openai",
        providerHost: "api.seedance.nz",
        modelProtocol: "openai-async-image",
        modelProtocolRuntime: "openai-async-image",
        modelId: "zhenzhen-image-nb-3-lowprice",
        displayName: "zhenzhen-image-nb-3-lowprice",
        capabilities: ["image.generate", "image.edit"],
        state: "ready",
        platform: "google",
        family: "gemini-3-pro-image",
        resolutions: ["1", "2", "4"],
        resolutionsExplicit: true,
      }],
    }),
    providerExecutionHttpStatus: () => 500,
    readCatalogIdentity: () => ({ instanceId: "inst-1", revision: 7 }),
    sendJson: (_res, _status, payload) => { sentPayload = payload; },
  });
  api.sendProviderModelCatalog({}, "image.generate", { image: true });
  assert.equal(sentPayload?.candidates?.[0]?.resolutionsExplicit, true);
  assert.deepEqual(sentPayload?.candidates?.[0]?.resolutions, ["1", "2", "4"]);

  const settingsTsx = fs.readFileSync(path.join(root, "neon-workbench/src/components/provider-model-settings.tsx"), "utf8");
  assert.match(settingsTsx, /const effectiveSelected = explicitResolutions \|\| selected\.length > 0 \? selected : defaultSelected/);
  assert.match(settingsTsx, /恢复默认/);
});

test("V4.1.6: Seedance openai-async-image routes /v1/image/generations, handles uploads/polling/failures, and custom execution works on non-APIMart OpenAI hosts", async () => {
  const os = require("node:os");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bendo-async-image-test-"));
  try {
    const hostApp = path.join(root, "host-sources", "app");
    const designSrc = path.join(root, "neon-workbench", "design-sources");
    for (const file of ["image-resolution-rules.js", "protocol-contracts.js", "model-capabilities.js", "media-image-contract.js", "provider-response-errors.js", "outbound-fetch.js", "outbound-route-policy.js"]) {
      if (fs.existsSync(path.join(hostApp, file))) fs.copyFileSync(path.join(hostApp, file), path.join(tmpDir, file));
    }
    for (const file of ["midjourney-parameter-rules.js", "provider-model-rules.js", "provider-protocol-registry.js", "media-protocol-adapters.js", "provider-protocol-engine.js"]) {
      fs.copyFileSync(path.join(designSrc, file), path.join(tmpDir, file));
    }
    const { inferModelConfiguration } = require(path.join(tmpDir, "provider-model-rules.js"));
    const { createProtocolRegistry } = require(path.join(tmpDir, "provider-protocol-registry.js"));
    const { createMediaProtocolAdapters } = require(path.join(tmpDir, "media-protocol-adapters.js"));
    const { createProtocolEngine } = require(path.join(tmpDir, "provider-protocol-engine.js"));

    const seedanceProvider = { id: "p-seedance", name: "Seedance", protocol: "openai", baseUrl: "https://api.seedance.nz/v1", apiKey: "sk-test" };

    // 1. Model inference for api.seedance.nz image models
    const inferred = inferModelConfiguration({ id: "zhenzhen-image-nb-3-lowprice" }, seedanceProvider);
    assert.equal(inferred.protocol, "openai-async-image");
    assert.deepEqual(inferred.capabilities, ["image.generate", "image.edit"]);

    // 2. Custom declarative execution protocol allowed on non-APIMart OpenAI hosts
    const customProtocols = [{
      id: "custom-async-image",
      scope: "model",
      runtimeProtocol: "apimart",
      capabilities: ["image.generate"],
      execution: {
        version: 1,
        operations: {
          "image.generate": {
            method: "POST",
            path: "/v1/image/generations",
            request: [{ from: "model.id", to: "model" }, { from: "input.prompt", to: "prompt" }],
            response: {
              taskId: "$.task_id",
              poll: { path: "/v1/image/generations/{taskId}" },
              status: "$.data.status",
              completed: ["SUCCESS"],
              failed: ["FAILURE"],
              result: "$.data.result_url",
            },
          },
        },
      },
    }];
    const adapters = createMediaProtocolAdapters({ wait: async () => {}, maxPolls: 5 });
    const registry = createProtocolRegistry({ adapters, getCustomProtocols: () => customProtocols });
    assert.equal(registry.isCompatible("openai", "openai-async-image", seedanceProvider), true);
    assert.equal(registry.isCompatible("openai", "custom-async-image", seedanceProvider), true);

    // 3. Engine auto-routes legacy saved openai/openai-images model on seedance.nz to openai-async-image
    const engine = createProtocolEngine({ registry });
    const resolved = engine.describeExecution(seedanceProvider, { id: "zhenzhen-image-nb-3-lowprice", protocol: "openai" }, "image.generate");
    assert.equal(resolved.runtimeProtocol, "openai-async-image");
    assert.equal(resolved.runnable, true);
    assert.equal(resolved.operation?.path, "/v1/image/generations");

    // 4. Full adapter roundtrip for Nano Banana 3 with local reference upload + polling
    const calls = [];
    let pollCount = 0;
    const fakeFetch = async (url, init = {}) => {
      calls.push({ url, method: init.method || "GET", body: typeof init.body === "string" ? JSON.parse(init.body) : "[FormData]" });
      if (url.endsWith("/v1/files/upload")) {
        return new Response(JSON.stringify({ url: "https://cdn.seedance.nz/uploaded-ref.png" }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.endsWith("/v1/image/generations") && init.method === "POST") {
        return new Response(JSON.stringify({ id: "task_nb3_001", task_id: "task_nb3_001", status: "queued" }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.endsWith("/v1/image/generations/task_nb3_001")) {
        pollCount += 1;
        if (pollCount === 1) {
          return new Response(JSON.stringify({ code: "success", data: { task_id: "task_nb3_001", status: "IN_PROGRESS", progress: "40%" } }), { status: 200, headers: { "content-type": "application/json" } });
        }
        return new Response(JSON.stringify({
          code: "success",
          data: {
            task_id: "task_nb3_001",
            status: "SUCCESS",
            progress: "100%",
            result_url: "https://cdn.seedance.nz/out-1.jpg",
            data: { status: "succeeded", content: { image_url: "https://cdn.seedance.nz/out-1.jpg", image_urls: ["https://cdn.seedance.nz/out-1.jpg"] } },
          },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };
    let submittedMeta = null;
    const result = await adapters["openai-async-image"].execute({
      provider: seedanceProvider,
      model: { id: "zhenzhen-image-nb-3-lowprice", protocol: "openai-async-image" },
      intent: "image.edit",
      input: { prompt: "把背景换成海边", inputImages: [{ dataUrl: "data:image/png;base64,iVBORw0KGgo=", filename: "ref.png" }] },
      params: { size: "3:2", resolution: "2", output_format: "png" },
      options: { onTaskSubmitted: (meta) => { submittedMeta = meta; } },
      fetch: fakeFetch,
    });
    assert.equal(submittedMeta?.protocol, "openai-async-image");
    assert.equal(submittedMeta?.taskId, "task_nb3_001");
    assert.equal(calls[0].url, "https://api.seedance.nz/v1/files/upload");
    assert.equal(calls[1].url, "https://api.seedance.nz/v1/image/generations");
    assert.deepEqual(calls[1].body, {
      model: "zhenzhen-image-nb-3-lowprice",
      prompt: "把背景换成海边",
      images: ["https://cdn.seedance.nz/uploaded-ref.png"],
      aspect_ratio: "3:2",
      resolution: "2K",
    });
    assert.deepEqual(result.data.map(item => item.url), ["https://cdn.seedance.nz/out-1.jpg"]);
    assert.equal(result.task_id, "task_nb3_001");

    // 5. Seedream uses metadata.resolution lowercase, and FAILURE preserves fail_reason
    const seedreamBodies = [];
    await assert.rejects(
      adapters["openai-async-image"].execute({
        provider: seedanceProvider,
        model: { id: "seedream-v5-pro-t2i", protocol: "openai-async-image" },
        intent: "image.generate",
        input: { prompt: "玻璃瓶海报" },
        params: { resolution: "2", size: "1:1" },
        options: {},
        fetch: async (url, init = {}) => {
          if (init.method === "POST") {
            seedreamBodies.push(JSON.parse(init.body));
            return new Response(JSON.stringify({ task_id: "task_fail_1", status: "queued" }), { status: 200, headers: { "content-type": "application/json" } });
          }
          return new Response(JSON.stringify({ code: "success", data: { task_id: "task_fail_1", status: "FAILURE", fail_reason: "图片触发安全审核" } }), { status: 200, headers: { "content-type": "application/json" } });
        },
      }),
      (error) => error.code === "UPSTREAM_TASK_FAILED" && /图片触发安全审核/.test(error.message),
    );
    assert.deepEqual(seedreamBodies[0], {
      model: "seedream-v5-pro-t2i",
      prompt: "玻璃瓶海报",
      metadata: { resolution: "2k", aspect_ratio: "1:1" },
    });

    // 6. image-job-manager allows resuming openai-async-image tasks
    const jobManagerSrc = fs.readFileSync(path.join(root, "host-sources/app/image-job-manager.js"), "utf8");
    assert.match(jobManagerSrc, /RESUMABLE_PROTOCOLS\s*=\s*\[[^\]]*"openai-async-image"/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("V4.1.6: agent-model-settings diagnoses unavailable selections with exact reasons and advanced-settings prevents save deadlock", () => {
  const { createAgentModelSettingsService } = require(path.join(root, "host-sources/app/agent-model-settings.js"));
  let stored = {
    primary: { providerId: "p-ok", modelId: "gpt-5" },
    candidates: [
      { providerId: "p-disabled", modelId: "claude-sonnet" },
      { providerId: "p-deleted", modelId: "old-model" },
      { providerId: "p-ok", modelId: "no-vision" },
      { providerId: "p-ok", modelId: "removed-model" },
    ],
  };
  const db = {
    getSetting: () => stored,
    setSetting: (_key, value) => { stored = value; },
  };
  const store = {
    listInternal: () => [
      {
        id: "p-ok",
        name: "主中转站",
        enabled: true,
        models: [
          { id: "gpt-5", displayName: "GPT-5", capabilities: ["llm.chat", "llm.chat.vision", "llm.tools"] },
          { id: "no-vision", displayName: "纯文本模型", capabilities: ["llm.chat"] },
        ],
      },
      {
        id: "p-disabled",
        name: "已停用服务",
        enabled: false,
        models: [{ id: "claude-sonnet", displayName: "Claude Sonnet", capabilities: ["llm.chat", "llm.chat.vision", "llm.tools"] }],
      },
    ],
  };
  const service = createAgentModelSettingsService({ db, store });
  const snap = service.get();
  assert.equal(snap.unavailable.length, 4);
  assert.equal(snap.unavailable[0].reasonCode, "provider_disabled");
  assert.match(snap.unavailable[0].reason, /已停用服务.*已停用/);
  assert.equal(snap.unavailable[1].reasonCode, "provider_missing");
  assert.match(snap.unavailable[1].reason, /已删除/);
  assert.equal(snap.unavailable[2].reasonCode, "missing_capabilities");
  assert.match(snap.unavailable[2].reason, /识图.*工具调用/);
  assert.equal(snap.unavailable[3].reasonCode, "model_missing");
  assert.match(snap.unavailable[3].reason, /移除/);

  assert.throws(
    () => service.save(stored),
    (error) => error.code === "invalid_agent_model" && /Claude Sonnet/.test(error.message) && /已停用/.test(error.message),
  );

  // Saving with cleaned candidates succeeds
  const saved = service.save({ primary: stored.primary, candidates: [] });
  assert.equal(saved.unavailable.length, 0);

  const settingsTsx = fs.readFileSync(path.join(root, "neon-workbench/src/pages/advanced-settings.tsx"), "utf8");
  assert.match(settingsTsx, /一键清理失效项/);
  assert.match(settingsTsx, /unavailableCandidates\.map/);
  assert.match(settingsTsx, /cleanCandidates/);
});

test("V4.1.6: canvas model picker updates trigger text before change event and avoids fixed stale CSS width", () => {
  const pickerSrc = fs.readFileSync(path.join(root, "neon-workbench/design-sources/image-model-picker.js"), "utf8");
  const cssSrc = fs.readFileSync(path.join(root, "neon-workbench/design-sources/neon-page-rebuild.css"), "utf8");
  const composerSrc = fs.readFileSync(path.join(root, "neon-workbench/design-sources/flora-generator-composer.js"), "utf8");

  const chooseStart = pickerSrc.indexOf("function choose(selectionId, variant)");
  const chooseBody = pickerSrc.slice(chooseStart, pickerSrc.indexOf("function createModelRow(", chooseStart));
  assert.ok(chooseBody.indexOf("renderTrigger()") > 0, "choose() must call renderTrigger()");
  assert.ok(chooseBody.indexOf("renderTrigger()") < chooseBody.indexOf('dispatchEvent(new EventConstructor("change"'), "renderTrigger() must run BEFORE dispatching change so composer measures the new label");
  assert.match(pickerSrc, /flora-model-trigger-updated/);

  const pickerCssSlice = cssSrc.slice(cssSrc.indexOf("/* Two-column series + provider-grouped model picker"), cssSrc.indexOf(".flora-generator-model-popover.is-series-layout"));
  assert.match(pickerCssSlice, /flex:\s*0 1 auto !important;/);
  assert.match(pickerCssSlice, /width:\s*auto !important;/);
  assert.doesNotMatch(pickerCssSlice, /width:\s*var\(--flora-model-picker-width/);

  assert.match(composerSrc, /measureModelPickerLabelPx/);
  assert.match(composerSrc, /addEventListener\("flora-model-trigger-updated"/);
});
