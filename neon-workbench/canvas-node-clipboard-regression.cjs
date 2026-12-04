const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const artifact = process.env.BENDO_CLIPBOARD_ARTIFACT
  ? path.resolve(process.env.BENDO_CLIPBOARD_ARTIFACT) : null;
const origin = process.env.AI_OS_TEST_URL || "http://127.0.0.1:33200";
process.env.AI_OS_TEST_URL = origin;
process.env.QA_RUNTIME_ROOT = artifact || path.resolve(root,
  "../AI-OS-Preview-Staging/video-hover-icon-centered-20261023-stage-r1/resources/app");
const { openFixture } = require("./dom-scaling-test-support.cjs");

const types = {
  ".html": "text/html", ".js": "application/javascript", ".css": "text/css",
  ".json": "application/json", ".svg": "image/svg+xml", ".woff2": "font/woff2",
};

async function main() {
  const fixture = await openFixture({ preparePage: async page => {
    if (!artifact || process.env.BENDO_CLIPBOARD_LIVE === "1") return;
    await page.route("**/*", async route => {
      const url = new URL(route.request().url());
      if (url.pathname.startsWith("/api/")) return route.fallback();
      if (url.origin !== new URL(origin).origin) return route.abort();
      const file = path.resolve(artifact, "." + (url.pathname === "/" ? "/index.html" : url.pathname));
      if (!file.startsWith(artifact + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
        return route.fulfill({ status: 404, body: "" });
      }
      return route.fulfill({ path: file, contentType: types[path.extname(file)] });
    });
  } });
  try {
    const { page } = fixture;
    await page.bringToFront();
    const sourceId = await page.evaluate(() => {
      const node = addCanvasText({ x: 90, y: 100 }, { text: "剪贴板测试 · 房间光影" });
      selectCanvasNode(node);
      window.__clipboardTrace = [];
      document.addEventListener("paste", event => {
        const text = event.clipboardData.getData("text/plain");
        __clipboardTrace.push(text.startsWith("ai-os-canvas:") ? "node-token" : text ? "plain-text" : "empty");
      }, true);
      return node.dataset.id;
    });
    await page.locator("body").click({ position: { x: 4, y: 4 } });
    await page.evaluate(id => selectCanvasNode(getCanvasNode(id)), sourceId);
    await page.keyboard.press("Control+c");
    await page.waitForFunction(() => canvasState.clipboard?.nodes.length === 1);
    await page.keyboard.press("Control+v");
    const result = await page.evaluate(() => ({
      secure: window.isSecureContext,
      nativeClipboard: !!navigator.clipboard,
      uuid: typeof crypto.randomUUID,
      clipboard: __clipboardTrace,
      nodes: [...document.querySelectorAll("#canvasPlane > .canvas-node-text")].map(node => ({
        id: node.dataset.id, content: getCanvasTextValue(node),
      })),
    }));
    console.log(JSON.stringify({ origin, artifact, ...result }));
    assert.equal(result.nodes.length, 2, "键盘粘贴应从真实 ClipboardEvent 创建副本");
    assert.equal(new Set(result.nodes.map(node => node.id)).size, 2);
    assert.equal(result.nodes.find(node => node.id !== sourceId).content, "剪贴板测试 · 房间光影");
    await page.locator("#infiniteCanvas").evaluate(viewport => {
      const rect = viewport.getBoundingClientRect();
      viewport.dispatchEvent(new MouseEvent("contextmenu", {
        bubbles: true, cancelable: true, button: 2, clientX: rect.left + 20, clientY: rect.top + 200,
      }));
    });
    await page.locator('#canvasContextMenu [data-canvas-action="copy-all"]').click({ timeout: 5000 });
    const contextClipboard = await page.evaluate(() => canvasState.clipboard?.nodes.map(node => node.kind));
    assert.ok(contextClipboard?.length, "右键复制所有节点应创建节点快照");
    await page.keyboard.press("Control+v");
    await page.waitForFunction(() => document.querySelectorAll("#canvasPlane > .canvas-node-text").length >= 3);
    console.log(JSON.stringify({ contextMenu: "copy-all", nodes: contextClipboard.length }));
    assert.deepEqual(fixture.errors, []);
    if (process.argv.includes("--extended")) {
      const sample = await page.evaluate(() => {
        const a = addCanvasText({ x: 200, y: 220 }, { text: "组内文字 A", focus: false });
        const b = addCanvasText({ x: 400, y: 220 }, { text: "组内文字 B", focus: false });
        const group = createCanvasNode("group");
        Object.assign(group.dataset, { x: "180", y: "200", width: "600", height: "330" });
        renderCanvasGroupNode(group, { title: "剪贴板测试组", memberIds: [a.dataset.id, b.dataset.id] });
        placeCanvasNode(group);
        canvasState.connections.push({ from: a.dataset.id, to: b.dataset.id, fromPort: "output", toPort: "input" });
        selectCanvasNode(group);
        return { ids: [group.dataset.id, a.dataset.id, b.dataset.id], boardId: canvasState.activeBoardId };
      });
      await page.keyboard.press("Control+c");
      await page.waitForFunction(() => canvasState.clipboard?.nodes.length === 3, null, { timeout: 5000 });
      await page.keyboard.press("Control+v");
      const groupCopies = await page.evaluate(({ids}) => {
        const copies = [...canvasState.selectedIds].map(id=>canvasVirtualStore.get(id));
        const group = copies.find(node=>node.kind==="group");
        const clonedIds = copies.map(node=>node.id);
        return { groupId:group?.id, members:group?.groupMembers, clonedIds,
          fresh:clonedIds.every(id=>!ids.includes(id)),
          edges:canvasState.connections.filter(edge=>clonedIds.includes(edge.from)&&clonedIds.includes(edge.to)).length };
      }, sample);
      assert.ok(groupCopies.fresh);
      assert.equal(groupCopies.clonedIds.length,3);
      assert.deepEqual(groupCopies.members.slice().sort(),groupCopies.clonedIds.filter(id=>id!==groupCopies.groupId).sort());
      assert.equal(groupCopies.edges,1);
      await page.evaluate(() => {
        restoreCanvasBoard({ id:"clipboard-mock-board-b", nodes:[], connections:[], viewport:{x:0,y:0,scale:1} });
        canvasState.activeBoardId="clipboard-mock-board-b";
      });
      await page.keyboard.press("Control+v");
      const across=await page.evaluate(() => ({
        models: [...canvasState.selectedIds].map(id=>canvasVirtualStore.get(id)),
        edgeCount:canvasState.connections.length,
      }));
      assert.equal(across.models.length,3);
      assert.equal(across.edgeCount,1);
      assert.deepEqual(across.models.filter(node=>node.kind==="text").map(node=>node.text).sort(),["组内文字 A","组内文字 B"]);
      console.log(JSON.stringify({ groupCopies, acrossBoard:across.models.length, acrossEdges:across.edgeCount }));

    }
  } finally {
    await fixture.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
