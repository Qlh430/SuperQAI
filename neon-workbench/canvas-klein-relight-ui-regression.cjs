const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");

const origin = process.env.AI_OS_TEST_URL || "http://127.0.0.1:33200";
const fixtureOutput = process.env.KLEIN_RELIGHT_UI_EVIDENCE || path.join(__dirname, "../.design/klein-relight-20261209/ui");
const scriptSource = process.env.KLEIN_RELIGHT_SCRIPT || path.join(__dirname, "design-sources/script-before-save-bridge.js");
const shellSource = process.env.KLEIN_RELIGHT_SHELL || path.join(__dirname, "design-sources/flora-node-shell.js");
const deployed = process.env.MEDIA_TOOLS_DEPLOYED === "1";

async function main() {
  await fs.promises.mkdir(fixtureOutput, { recursive: true });
  const browser = await chromium.launch({ channel: "msedge" });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    const errors = [];
    const submitted = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.route("**/api/**", route => route.fulfill({ json: {
      authenticated: false, models: [], providers: [], boards: [], projects: [], resources: [], records: [], preferences: {}, settings: {},
    } }));
    for (const endpoint of ["klein-relight", "kandinsky-video-sr"]) {
      await page.route(`**/api/${endpoint}`, route => {
        if (route.request().method() === "POST") {
          submitted.push({ endpoint, ...route.request().postDataJSON() });
          return route.fulfill({ status: 202, json: { task_id: `qa-${endpoint}` } });
        }
        return route.fulfill({ json: { available: true } });
      });
    }
    await page.route("**/api/upscale/status?*", route => {
      const id = new URL(route.request().url()).searchParams.get("id");
      return route.fulfill({ json: { id, status: "success", progress: 100,
        images: ["/output/qa-klein.png"], videos: ["/output/qa-original.mp4"], asset_id: "qa-result-asset",
        tool_metadata: { workflowVersion: id.endsWith("relight") ? "klein-adaptive-lighting-relight-v1" : "kandinsky-video-sr-2.0" },
      } });
    });
    await page.route("**/qa-klein.png", route => route.fulfill({
      path: "Q:/AI下载/clipspace-painted-masked-1796785321543.png", contentType: "image/png",
    }));
    await page.route("**/output/qa-original.mp4", route => route.fulfill({
      path: "Q:/AI下载/MiniMax_H3_2026_8_10_17_11_28.mp4", contentType: "video/mp4",
    }));
    if (!deployed) {
    await page.route("**/script.js*", route => route.fulfill({ path: scriptSource, contentType: "application/javascript" }));
    await page.route("**/flora-node-shell.js*", route => route.fulfill({ path: shellSource, contentType: "application/javascript" }));
    await page.route("**/canvas-feature-registry.js*", route => route.fulfill({
      path: path.join(__dirname, "design-sources/canvas-feature-registry.js"), contentType: "application/javascript",
    }));
    await page.route("**/canvas-features/tool-upscale.js*", route => route.fulfill({
      path: path.join(__dirname, "design-sources/canvas-features/tool-upscale.js"), contentType: "application/javascript",
    }));
    }
    await page.goto(origin, { waitUntil: "networkidle" });
    const result = await page.evaluate(async () => {
      const loaded = await AiOsModuleLoader.ensure(["canvas-runtime", "canvas-node-generator", "canvas-node-video-api", "canvas-node-video-output", "canvas-node-media"]);
      if (loaded?.ok === false) throw new Error(JSON.stringify(loaded));
      await loadCanvasBoards();
      canvasState.activeBoardId = "qa-klein-relight";
      const surface = document.createElement("div");
      surface.id = "neonEngineSurface";
      surface.style.cssText = "position:fixed;inset:0;z-index:2147483000;display:flex;background:#080a0e";
      const view = document.querySelector("#canvasView");
      surface.append(view); document.body.append(surface);
      view.hidden = false; view.classList.add("active"); view.style.cssText = "width:100%;height:100%";
      document.querySelector("#canvasEditorScreen").hidden = false;
      document.body.classList.add("canvas-surface-open");
      showCanvasEditor();
      const node = addCanvasImageGeneratorNode({ x: 180, y: 180 });
      node.dataset.assetId = "qa-asset-klein";
      node.dataset.nodeTitle = "QA 原图";
      node.dataset.resultSrc = "/output/qa-klein.png";
      node.dataset.resultDownloadUrl = "/output/qa-klein.png";
      updateCanvasGenerationResult(node, { src: "/output/qa-klein.png", savedUrl: "/output/qa-klein.png", name: "QA 原图.png", assetId: "qa-asset-klein" });
      ensureCanvasNodeChrome(node);
      window.CanvasFloraNodeShell.mount(node);
      window.CanvasFloraNodeShell.syncToolbar(node);
      window.CanvasFloraNodeShell.mount(node);
      window.CanvasFloraNodeShell.syncToolbar(node);
      const plugin = { ok: Boolean(window.CanvasFeatureRegistry?.hasTool("upscale")) };
      if (plugin?.ok === false) throw new Error(JSON.stringify(plugin));
      selectCanvasNode(node);
      window.qaRelightNodeId = node.dataset.id;
      return { id: node.dataset.id, hasShell: Boolean(window.CanvasFloraNodeShell), hasBar: Boolean(window.CanvasNodeActionBar), createdShell: Boolean(window.CanvasFloraNodeShell.mount(node)), classes: node.className, flora: node.dataset.floraNode,
        tools: CanvasFeatureRegistry.listTools(),
        toolbar: [...node.querySelectorAll("[data-flora-action]")].map(button => button.dataset.floraAction) };
    });
    assert.ok(result.toolbar.includes("klein-relight"), "图片工具栏应注册溶图入口");
    assert.ok(result.tools.includes("klein-relight"), "溶图功能应注册到现有画布插件");
    await page.locator(`[data-id="${result.id}"] [data-flora-action="klein-relight"]`).click();
    await page.waitForSelector('.flora-node-tool-panel[data-flora-tool="klein-relight"]');
    const panel = page.locator('.flora-node-tool-panel[data-flora-tool="klein-relight"]');
    assert.equal(await panel.locator("strong").textContent(), "溶图");
    assert.equal(await panel.locator("select").inputValue(), "medium");
    assert.deepEqual(await panel.locator("select option").allTextContents(), ["轻度", "中度", "重度"]);
    await fs.promises.mkdir(fixtureOutput, { recursive: true });
    await page.screenshot({ path: path.join(fixtureOutput, "panel-medium.png") });
    for (const profile of ["light", "heavy"]) {
      await panel.locator("select").selectOption(profile);
      await page.screenshot({ path: path.join(fixtureOutput, `panel-${profile}.png`) });
    }
    await panel.locator("button", { hasText: "取消" }).click();
    assert.equal(await panel.count(), 0, "取消应关闭并清理面板");
    await page.locator(`[data-id="${result.id}"] [data-flora-action="klein-relight"]`).click();
    await panel.locator('[data-flora-tool-submit]').click();
    await page.waitForFunction(() => [...document.querySelectorAll(".canvas-node")].some(node => node.dataset.imageName === "溶图结果.png"));
    const videoIds = await page.evaluate(() => {
      const emptyImage = addCanvasImageGeneratorNode({ x: 550, y: 100 });
      const empty = addCanvasVideoGeneratorNode({ x: 650, y: 100 });
      const loaded = addCanvasVideoNode({ x: 240, y: 120 }, { src: "/output/qa-original.mp4", name: "QA 视频.mp4" });
      for (const node of [emptyImage, empty, loaded]) { CanvasFloraNodeShell.mount(node); CanvasFloraNodeShell.syncToolbar(node); }
      canvasState.x = 100; canvasState.y = 120; canvasState.scale = 1;
      applyCanvasTransformNow();
      selectCanvasNode(loaded);
      return { empty: empty.dataset.id, loaded: loaded.dataset.id, emptyImage: emptyImage.dataset.id };
    });
    assert.equal(await page.locator(`[data-id="${videoIds.emptyImage}"] [data-flora-action="klein-relight"]`).isDisabled(), true);
    assert.equal(await page.locator(`[data-id="${videoIds.empty}"] [data-flora-action="video-upscale"]`).isDisabled(), true);
    await page.evaluate(id => {
      const node = getCanvasNode(id);
      applyCanvasGenerationHistoryItem(node, { kind: "video", src: "/output/qa-original.mp4" });
    }, videoIds.empty);
    assert.equal(await page.locator(`[data-id="${videoIds.empty}"] [data-flora-action="video-upscale"]`).isEnabled(), true);
    await page.evaluate(id => applyCanvasGenerationHistoryItem(getCanvasNode(id), null), videoIds.empty);
    assert.equal(await page.locator(`[data-id="${videoIds.empty}"] [data-flora-action="video-upscale"]`).isDisabled(), true);
    const button = page.locator(`[data-id="${videoIds.loaded}"] [data-flora-action="video-upscale"]`);
    await button.click();
    const videoPanel = page.locator('.flora-node-tool-panel[data-flora-tool="video-upscale"]');
    assert.equal(await videoPanel.locator("strong").textContent(), "视频放大");
    assert.equal(await videoPanel.locator("select").inputValue(), "2x");
    assert.deepEqual(await videoPanel.locator("select option").allTextContents(), ["2x", "4x"]);
    await page.screenshot({ path: path.join(fixtureOutput, "video-upscale-2x.png") });
    await videoPanel.locator("select").selectOption("4x");
    await page.screenshot({ path: path.join(fixtureOutput, "video-upscale-4x.png") });
    try { await videoPanel.locator("[data-flora-tool-submit]").click({ timeout: 5000 }); }
    catch (error) {
      console.error(JSON.stringify({ errors, submitted, state: await page.evaluate(() => ({
        status: document.querySelector("#canvasStatus")?.textContent,
        outputNodes: [...document.querySelectorAll(".canvas-node-video-output")].map(node => ({ id: node.dataset.id, name: node.dataset.videoName })),
      })).catch(() => null) }));
      throw error;
    }
    await page.waitForFunction(() => [...document.querySelectorAll(".canvas-node-video-output")].some(node => node.dataset.videoName === "视频放大-4x.mp4"));
    assert.equal(submitted.find(item => item.endpoint === "klein-relight")?.profile, "medium");
    assert.equal(submitted.find(item => item.endpoint === "kandinsky-video-sr")?.scale, "4x");
    assert.equal(submitted.find(item => item.endpoint === "kandinsky-video-sr")?.video, "/output/qa-original.mp4");
    const saved = await page.evaluate(sourceId => {
      const output = [...document.querySelectorAll(".canvas-node-video-output")]
        .find(node => node.dataset.videoName === "视频放大-4x.mp4");
      const model = serializeCanvasNode(output);
      const replay = createCanvasNode("video-output");
      renderCanvasVideoOutputNode(replay, getCanvasVideoOutputRenderOptions(model));
      return {
        link: canvasState.connections.some(wire => wire.from === sourceId && wire.to === output.dataset.id),
        registeredAsset: model.videoHistory[0]?.assetId,
        version: model.videoHistory[0]?.toolMetadata?.workflowVersion,
        source: resolveCanvasVideoToolSource(replay)?.url,
        playerSource: replay.querySelector("video")?.getAttribute("src"),
      };
    }, videoIds.loaded);
    assert.deepEqual(saved, { link: true, registeredAsset: "qa-result-asset", version: "kandinsky-video-sr-2.0",
      source: "/output/qa-original.mp4", playerSource: "/output/qa-original.mp4" });
    await fs.promises.writeFile(path.join(fixtureOutput, "ui-result.json"), JSON.stringify({ submitted, saved, errors }, null, 2));
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ ...result, panelDefault: "medium", choices: ["light", "medium", "heavy"], errors }));
  } finally {
    await browser.close();
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
