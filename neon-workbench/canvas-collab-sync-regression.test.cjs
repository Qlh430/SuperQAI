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
