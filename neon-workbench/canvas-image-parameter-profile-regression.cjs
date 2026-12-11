const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

process.env.AI_OS_TEST_URL ||= "http://127.0.0.1:33200";
process.env.QA_RUNTIME_ROOT ||= path.resolve(__dirname, "../../AI-OS-Preview-Staging/video-hover-icon-centered-20261023-stage-r1/resources/app");
const { openFixture } = require("./dom-scaling-test-support.cjs");
const rules = require("../host-sources/app/image-resolution-rules");
const { imageParametersForModel } = require("../host-sources/app/image-model-rules");
const evidence = path.resolve(__dirname, "../.design/protocol-center-20261210");
const modelId = "gemini-nano-banana-3";
const model = {
  id: modelId, modelId, displayName: modelId, providerId: "qa-apimart", providerName: "APIMART",
  providerHost: "api.apimart.ai", providerProtocol: "openai", modelProtocol: "gemini", platform: "openai",
  capabilities: ["image.generate", "image.edit"],
};
const profile = rules.normalizeImageParameterProfile(imageParametersForModel(model));
const fixed = { ...model, id: "qa-fixed", modelId: "qa-fixed", imageParameters: rules.normalizeImageParameterProfile({ mode: "fixed-size", sizes: ["1024x1024", "1152x2048"] }) };
const custom = { ...model, id: "qa-custom", modelId: "qa-custom", imageParameters: rules.normalizeImageParameterProfile({ mode: "custom-size" }) };
const before = process.argv.includes("--before");

async function main() {
  const fixture = await openFixture({ width: 1440, height: 990 });
  const { page } = fixture;
  const requests = [];
  try {
    if (before) {
      const backup = path.resolve(__dirname, "../.design/deploy-backups/2026-12-10T09-40-23-405Z-components");
      for (const file of ["script.js", "flora-generator-parameters.js"]) {
        await page.route(`**/${file}*`, route => route.fulfill({ path: path.join(backup, file), contentType: "text/javascript" }));
      }
    }
    await page.route("**/api/image-models", route => route.fulfill({ json: {
      models: [before ? model : { ...model, imageParameters: profile }, fixed, custom],
      defaultModel: model.id, revision: 1,
      platforms: { [model.id]: model.platform },
      resolutions: { [model.id]: before ? ["1", "2", "4"] : profile.resolutions },
    } }));
    await page.route("**/api/image-jobs", route => {
      requests.push(route.request().postDataJSON());
      return route.fulfill({ status: 400, json: { code: "invalid_request", error: "QA 请求已拦截" } });
    });
    const id = await page.evaluate(async id => {
      await loadImageModels();
      const node = addCanvasImageGeneratorNode({ x: 0, y: 0 }, { focus: false });
      const select = node.querySelector(".canvas-node-model");
      select.dataset.modelSelection = "exact";
      select.value = id;
      select.dispatchEvent(new Event("change", { bubbles: true }));
      selectCanvasNode(node);
      canvasState.scale = 0.75;
      canvasState.x = window.innerWidth / 2 - 150;
      canvasState.y = 100;
      applyCanvasTransformNow();
      return node.dataset.id;
    }, model.id);
    const node = page.locator(`.canvas-node[data-id="${id}"]`);
    const trigger = node.locator(".flora-generator-parameter-trigger").first();
    const panel = node.getByRole("dialog", { name: "图片参数" });
    const choice = (kind, value) => panel.locator(`[data-param-kind="${kind}"][data-param-value="${value}"]`);
    const choose = async (kind, value) => {
      if (!await panel.isVisible()) await trigger.click();
      await choice(kind, value).click();
    };
    await choose("size", before ? "1152x2048" : "9:16");
    await choose("resolution", before ? "1" : "2");
    await page.screenshot({ path: path.join(evidence, before ? "image-parameters-before.png" : "image-parameters-after.png") });
    if (before) {
      assert.match(await trigger.textContent(), /2K 9:16 · 1K/);
      return;
    }
    assert.match(await trigger.textContent(), /9:16 · 2K/);
    assert.deepEqual(await panel.locator('[data-param-kind="size"]').evaluateAll(buttons => buttons.map(button => button.dataset.paramValue)), profile.ratios);
    assert.deepEqual(await panel.locator('[data-param-kind="resolution"]').allTextContents(), ["1K", "2K", "4K", "8K"]);
    await panel.getByRole("button", { name: "关闭图片参数" }).click();
    await node.evaluate(element => {
      const prompt = element.querySelector(".canvas-node-prompt");
      prompt.value = "苹果园";
      prompt.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const run = async () => {
      const request = page.waitForRequest("**/api/image-jobs");
      await node.locator(".canvas-node-run").click();
      await request;
      await node.locator(".canvas-node-run").waitFor({ state: "visible" });
    };
    await run();
    assert.equal(requests[0].prompt, "苹果园");
    assert.equal(requests[0].size, "9:16");
    assert.equal(requests[0].resolution, "2k");
    await choose("size", "1:8");
    await choose("resolution", "8");
    await panel.getByRole("button", { name: "关闭图片参数" }).click();
    await run();
    assert.equal(requests[1].size, "1:8");
    assert.equal(requests[1].resolution, "8k");
    const legacy = await node.evaluate(element => {
      const saved = serializeCanvasNode(element);
      const restored = restoreCanvasBoardNode({
        ...saved, id: "qa-legacy-image-parameters", size: "1152x2048", resolution: "1", x: 500,
      }, {}, { maxId: 0 });
      return {
        model: restored.querySelector(".canvas-node-model")?.value,
        savedModel: saved.model,
        savedSize: saved.size,
        mode: restored.querySelector(".canvas-node-size")?.dataset.imageParameterMode,
        size: restored.querySelector(".canvas-node-size")?.value,
        resolution: restored.querySelector(".canvas-node-resolution")?.value,
        compatibility: getCanvasNodeResolutionCompatibility(restored),
      };
    });
    assert.equal(legacy.size, "9:16", JSON.stringify(legacy));
    assert.equal(legacy.resolution, "unresolved");
    assert.equal(legacy.compatibility.supported, false);
    await page.evaluate(() => AiOsModuleLoader.ensure(["canvas-node-comfy"]));
    const engine = node.locator("select.flora-generation-mode");
    await engine.selectOption("comfyui");
    assert.equal(await node.locator(".canvas-comfy-mode").inputValue(), "qwen-image21");
    assert.ok(await node.locator(".canvas-comfy-aspect option").count() > 1);
    assert.ok(await node.locator(".canvas-comfy-megapixels option").count() > 1);
    await engine.selectOption("api");
    assert.equal(await node.locator(".canvas-node-model").inputValue(), model.id);
    assert.equal(await node.locator(".canvas-node-size").inputValue(), "1:8");
    assert.equal(await node.locator(".canvas-node-resolution").inputValue(), "8");
    for (const [id, customExpected] of [[fixed.id, false], [custom.id, true]]) {
      await node.evaluate((element, id) => {
        const select = element.querySelector(".canvas-node-model");
        select.value = id;
        select.dispatchEvent(new Event("change", { bubbles: true }));
      }, id);
      await trigger.evaluate(element => element.click());
      assert.equal(await panel.getByRole("region", { name: "选择分辨率" }).isVisible(), false);
      assert.equal(await choice("size", "custom").isVisible(), customExpected);
      await panel.getByRole("button", { name: "关闭图片参数" }).evaluate(element => element.click());
    }
    assert.deepEqual(fixture.errors, []);
    fs.writeFileSync(path.join(evidence, "image-parameter-intercepted.json"), JSON.stringify(requests.map(({ model, size, resolution, n, prompt }) => ({ model, size, resolution, n, prompt })), null, 2));
    console.log("图片参数界面、9:16 · 2K、1:8 · 8K、固定尺寸、自定义控件及请求拦截通过。");
  } finally {
    await fixture.browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
