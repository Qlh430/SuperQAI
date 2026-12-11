const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");

const output = process.env.BENDO_TEXT_WIRE_EVIDENCE;
const origin = process.env.AI_OS_TEST_URL || "http://127.0.0.1:33200";
const originals = process.argv.slice(2);
assert.equal(originals.length, 2, "请提供两张真实 QA 参考图片");

async function main() {
  const browser = await chromium.launch({ channel: "msedge" });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    const errors = [];
    const chats = [];
    const generation = {};
    const savedNodes = new Map();
    const savedEdges = new Map();
    let revision = 0;
    page.on("pageerror", error => errors.push(error.message));
    await page.route("**/api/**", route => {
      const request = route.request();
      const pathname = new URL(request.url()).pathname;
      if (pathname.endsWith("/viewport")) return route.fulfill({ json: {
        engineVersion: "canvas-visual-fidelity-v2", mode: "detail", complete: true,
        nodes: [...savedNodes.values()], connections: [...savedEdges.values()], boardRevision: revision,
      } });
      if (pathname.endsWith("/operations") && request.method() === "POST") {
        revision += 1;
        const results = request.postDataJSON().operations.map(op => {
          const index = op.type.startsWith("node.") ? savedNodes : op.type.startsWith("connection.") ? savedEdges : null;
          if (op.type.endsWith(".delete")) index?.delete(op.entityId);
          else if (op.after) index?.set(op.entityId, op.after);
          return { operationId: op.operationId, status: "applied", entityId: op.entityId, entityRevision: revision };
        });
        return route.fulfill({ json: { success: true, boardRevision: revision, results } });
      }
      return route.fulfill({ json: {
        revision, authenticated: false, models: [], providers: [], boards: [], projects: [], resources: [], preferences: {}, settings: {},
      } });
    });
    await page.route("**/api/vision-models", route => route.fulfill({ json: { models: [
      { id: "qa-chat", modelId: "qa-chat", providerId: "qa", providerName: "测试", capabilities: ["llm.chat.vision"], state: "online" },
    ] } }));
    await page.route("**/api/chat", route => {
      chats.push(route.request().postDataJSON());
      return route.fulfill({ json: { choices: [{ message: { content: "QA 已生成的上游正文" } }] } });
    });
    await page.route("**/api/providers/audio-models", route => route.fulfill({ json: { models: [
      { id: "qa-music", modelId: "ace-step", providerId: "qa", modelProtocol: "comfyui", capabilities: ["audio.generate"] },
    ] } }));
    await page.route("**/api/video-models", route => route.fulfill({ json: { models: [
      { id: "qa-video", modelId: "qa-video", providerId: "qa", capabilities: ["video.generate"] },
    ] } }));
    for (const endpoint of ["videos", "providers/generate-audio"]) {
      await page.route(`**/api/${endpoint}`, route => {
        generation[endpoint] = route.request().postDataJSON();
        return route.fulfill({ status: 400, json: { error: "隔离 QA 已记录请求" } });
      });
    }
    for (const [index, filename] of originals.entries()) {
      await page.route(`**/qa-text-wire-${index}.jpg`, route => route.fulfill({ path: filename, contentType: "image/jpeg" }));
    }
    const scriptOverride = process.env.BENDO_TEXT_WIRE_SCRIPT;
    if (scriptOverride) {
      await page.route("**/script.js*", route => route.fulfill({ path: scriptOverride, contentType: "application/javascript" }));
    }
    const boot = async () => {
      await page.goto(origin, { waitUntil: "networkidle" });
      await page.evaluate(async () => {
        const loaded = await AiOsModuleLoader.ensure(["canvas-runtime", "canvas-node-text", "canvas-node-media", "canvas-node-asset-collection"]);
        if (loaded?.ok === false) throw new Error(JSON.stringify(loaded));
        await loadVisionModels();
        await loadCanvasBoards();
        canvasState.activeBoardId = "qa-text-wire";
        const surface = document.createElement("div");
        surface.id = "neonEngineSurface";
        surface.style.cssText = "position:fixed;inset:0;z-index:2147483000;display:flex;flex-direction:column;background:#080a0e";
        const view = document.querySelector("#canvasView");
        surface.append(view);
        document.body.append(surface);
        view.hidden = false;
        view.classList.add("active");
        view.style.cssText = "flex:1;min-height:0;width:100%";
        document.querySelector("#canvasEditorScreen").hidden = false;
        document.body.classList.add("canvas-surface-open");
        showCanvasEditor();
      });
    };
    await boot();
    const ids = await page.evaluate(() => {
      const asset = (index, x, y) => addCanvasAssetCollection({ x, y }, {
        mode: "single", title: `真实参考图 ${index + 1}`,
        members: [{ id: `qa-image-${index}`, kind: "image", name: `参考图 ${index + 1}.jpg`, src: `/qa-text-wire-${index}.jpg` }],
      });
      const first = asset(0, 65, 70);
      const second = asset(1, 65, 510);
      const text = addCanvasText({ x: 490, y: 315 }, { focus: false });
      const image = addCanvasImageGeneratorNode({ x: 1000, y: 95 });
      const next = addCanvasText({ x: 1000, y: 640 }, { focus: false });
      canvasState.scale = 0.9;
      canvasState.x = 40;
      canvasState.y = 75;
      applyCanvasTransformNow();
      return Object.fromEntries(Object.entries({ first, second, text, image, next }).map(([key, node]) => [key, node.dataset.id]));
    });
    await page.evaluate(() => {
      window.qaWireStatuses = [];
      const status = setCanvasStatus;
      setCanvasStatus = message => { window.qaWireStatuses.push(message); status(message); };
      window.qaWireAttempts = [];
      const connect = connectCanvasNodes;
      connectCanvasNodes = (...args) => {
        window.qaWireAttempts.push(args.map((arg, index) => index < 2 ? [arg, getCanvasNode(arg)?.className] : arg));
        return connect(...args);
      };
    });
    const screenshot = async file => {
      if (!output) return;
      fs.mkdirSync(output, { recursive: true });
      await page.screenshot({ path: path.join(output, file) });
    };
    const drag = async (sourceId, targetId) => {
      await page.evaluate(id => selectCanvasNode(ensureCanvasNodeMounted(id)), sourceId);
      const source = page.locator(`[data-id="${sourceId}"] [data-canvas-port="output"]`).first();
      await source.waitFor({ state: "visible" });
      const from = await source.boundingBox();
      const to = await page.evaluate(id => {
        const box = getCanvasConnectionNodeBox(id);
        const plane = document.querySelector("#canvasPlane").getBoundingClientRect();
        return { x: plane.x + (box.right - 40) * canvasState.scale, y: plane.y + (box.top + box.bottom) / 2 * canvasState.scale };
      }, targetId);
      assert.ok(from && to, "连线端口和节点应可见");
      await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
      await page.mouse.down();
      await page.mouse.move(to.x, to.y, { steps: 12 });
      await page.mouse.up();
    };
    await page.evaluate(async () => {
      await Promise.all([0, 1].map(index => {
        const image = new Image();
        image.src = `/qa-text-wire-${index}.jpg`;
        return image.decode();
      }));
    });
    await drag(ids.first, ids.text);
    const firstStatus = await page.evaluate(() => qaWireStatuses.slice());
    await screenshot(process.env.BENDO_TEXT_WIRE_BASELINE ? "before-image-to-text.png" : "after-image-to-text.png");
    await drag(ids.text, ids.image);
    const secondStatus = await page.evaluate(() => qaWireStatuses.slice());
    await screenshot(process.env.BENDO_TEXT_WIRE_BASELINE ? "before-empty-text-output.png" : "after-empty-text-output.png");
    console.log(JSON.stringify({ firstStatus, secondStatus, ids, attempts: await page.evaluate(() => qaWireAttempts) }));
    const edges = () => page.evaluate(() => canvasState.connections.map(({ from, to }) => [from, to]));
    assert.deepEqual(await edges(), [[ids.first, ids.text], [ids.text, ids.image]]);
    await drag(ids.second, ids.text);
    await drag(ids.text, ids.next);
    assert.deepEqual((await edges()).slice(2), [[ids.second, ids.text], [ids.text, ids.next]]);
    await page.evaluate(id => selectCanvasNode(ensureCanvasNodeMounted(id)), ids.text);
    const panel = page.locator(`[data-id="${ids.text}"] .flora-generator-composer`).first();
    assert.equal(await panel.locator(".canvas-llm-thumb img").count(), 2);
    await screenshot("after-two-image-references.png");
    await page.evaluate(({ text, next, image }) => {
      connectCanvasNodes(next, text);
      connectCanvasNodes(text, text);
      connectCanvasNodes(text, image);
      connectCanvasNodes(text, next, "input", "input");
    }, ids);
    assert.deepEqual(await edges(), [[ids.first, ids.text], [ids.text, ids.image], [ids.second, ids.text], [ids.text, ids.next]]);
    const extra = await page.evaluate(({ text, next }) => {
      const video = addCanvasApiVideoNode({ x: 1900, y: 50 });
      const audio = addCanvasAudioGeneratorNode({ x: 1900, y: 500 });
      const blankImage = addCanvasImageGeneratorNode({ x: 1900, y: 900 });
      const videoAsset = addCanvasVideoNode({ x: 2600, y: 600 }, { name: "视频素材" });
      const audioAsset = addCanvasAudioNode({ x: 2600, y: 850 }, { name: "音频素材" });
      const textNode = ensureCanvasNodeMounted(text);
      connectCanvasNodes(text, video.dataset.id);
      connectCanvasNodes(text, audio.dataset.id);
      connectCanvasNodes(blankImage.dataset.id, text);
      connectCanvasNodes(video.dataset.id, next);
      connectCanvasNodes(videoAsset.dataset.id, text);
      connectCanvasNodes(audioAsset.dataset.id, text);
      return { video: video.dataset.id, audio: audio.dataset.id, blankImage: blankImage.dataset.id,
        model: textNode.querySelector(".canvas-llm-model").value };
    }, ids);
    assert.deepEqual((await edges()).slice(4), [[ids.text, extra.video], [ids.text, extra.audio], [extra.blankImage, ids.text]]);
    const pending = await page.evaluate(({ text, image, video, audio }) => {
      const prompt = getCanvasPendingPromptInput(ensureCanvasNodeMounted(text));
      return [prompt, ...[image, video, audio].map(id => getCanvasPendingPromptInput(ensureCanvasNodeMounted(id)))];
    }, { ...ids, ...extra });
    assert.match(pending[0], /上游图片.*没有可用/);
    for (const message of pending.slice(1)) assert.match(message, /上游文字.*没有内容/);
    await panel.locator(".canvas-llm-run").click();
    assert.equal(chats.length, 0, "上游图像未准备时不能提交");
    await page.evaluate(({ text, blankImage }) => {
      disconnectCanvasNodes(blankImage, text);
      selectCanvasNode(ensureCanvasNodeMounted(text));
    }, { ...ids, ...extra });
    const editor = panel.locator(".flora-prompt-mention-editor");
    const addMention = async (sourceId) => {
      await panel.locator(".flora-prompt-mention-trigger").click();
      await page.locator(`.flora-reference-picker-item[data-reference-id*="${sourceId}"]:visible`).first().click();
    };
    await editor.click();
    await page.keyboard.insertText("对比");
    await addMention(ids.first);
    await page.keyboard.insertText("与");
    await addMention(ids.second);
    assert.deepEqual(await editor.locator(".flora-prompt-mention-label").allTextContents(), ["@图片1", "@图片2"]);
    assert.equal(await editor.locator(".flora-prompt-mention-chip img[src]").count(), 2);
    await screenshot("after-image-mentions.png");
    const slots = await page.evaluate(id => readCanvasPromptMentions(ensureCanvasNodeMounted(id))
      .map(ref => ({ sourceId: ref.sourceNodeId, url: ref.url })), ids.text);
    assert.deepEqual(slots.map(item => item.sourceId), [ids.first, ids.second]);
    const visionError = await page.evaluate(async id => {
      const node = ensureCanvasNodeMounted(id);
      const model = visionModelCatalog.find(item => item.id === node.querySelector(".canvas-llm-model").value);
      const saved = model.capabilities;
      try {
        model.capabilities = ["llm.chat"];
        await runCanvasLlmNode(node);
        return getCanvasNodeStatusElement(node)?.textContent;
      } finally {
        model.capabilities = saved;
      }
    }, ids.text);
    assert.match(visionError, /不支持图片输入/);
    assert.equal(chats.length, 0);
    await panel.locator(".canvas-llm-run").click();
    await page.waitForFunction(id => getCanvasTextValue(ensureCanvasNodeMounted(id)) === "QA 已生成的上游正文", ids.text);
    const content = chats[0].messages[0].content;
    assert.equal(content[0].text, "对比@图片1与@图片2");
    assert.equal(content.filter(item => item.type === "image_url").length, 2);
    for (const [index, item] of content.filter(item => item.type === "image_url").entries()) {
      assert.deepEqual(Buffer.from(item.image_url.url.split(",")[1], "base64"), fs.readFileSync(originals[index]));
    }
    const videoState = await page.evaluate(async ({ video, audio }) => {
      await loadCanvasAudioModels();
      const audioNode = ensureCanvasNodeMounted(audio);
      const audioDraft = audioNode.querySelector(".canvas-audio-generator-prompt");
      audioDraft.value = "音频草稿";
      audioDraft.dispatchEvent(new Event("input", { bubbles: true }));
      await window.CanvasAudioGenerator.run(audioNode);
      const videoNode = ensureCanvasNodeMounted(video);
      const select = videoNode.querySelector(".canvas-api-video-model");
      fillCanvasApiVideoModelSelect(select, "qa-video");
      select.dataset.catalogUnavailable = "false";
      videoNode.dataset.apiVideoModel = "qa-video";
      videoNode.querySelector(".canvas-api-video-prompt-input").value = "视频草稿";
      await runCanvasApiVideoNode(videoNode);
      return videoNode.querySelector(".canvas-h3-status")?.textContent;
    }, { ...ids, ...extra });
    assert.equal(generation["providers/generate-audio"]?.prompt, "QA 已生成的上游正文\n\n音频草稿");
    assert.equal(generation.videos?.prompt, "QA 已生成的上游正文\n\n视频草稿", videoState);
    const restored = await page.evaluate(async ({ text, image, next, second, video, audio }) => {
      const source = ensureCanvasNodeMounted(text);
      setCanvasTextValue(source, "");
      refreshCanvasConnectedNodes(text);
      if (getCanvasIncomingTexts(image).length) throw new Error("上游清空后仍读取到缓存文字");
      setCanvasTextValue(source, "上游更新后的正文");
      refreshCanvasConnectedNodes(text);
      const targets = [image, next, video, audio].map(ensureCanvasNodeMounted);
      const prompts = targets.map(node => getCanvasGenerationPrompt(node, "保留下游草稿"));
      const scope = {
        scope: { boardId: canvasState.activeBoardId, runId: "qa-text-wires" },
        assertActive() {},
        nextFrame: () => new Promise(resolve => requestAnimationFrame(resolve)),
      };
      const agentText = await createAgentCanvasNode("text", { x: 2500, y: 50 }, scope);
      const agentImage = await createAgentCanvasNode("image", { x: 3000, y: 50 }, scope);
      const agentEdge = await connectAgentCanvasNodes({ from_id: agentText.node_id, to_id: agentImage.node_id }, scope);
      disconnectCanvasNodes(second, text);
      const remaining = getCanvasIncomingRefs(text).map(item => item.sourceNodeId);
      const missingReference = resolveCanvasPromptMaterials(source).error;
      const board = serializeCanvasBoard();
      await saveCanvasBoardNow();
      return { prompts, board, agentEdge, remaining, missingReference };
    }, { ...ids, ...extra });
    assert.deepEqual(restored.prompts, Array(4).fill("上游更新后的正文\n\n保留下游草稿"));
    assert.deepEqual(restored.remaining, [ids.first]);
    assert.match(restored.missingReference || "", /@图片2.*失效/);
    assert.ok(restored.agentEdge.from_id && restored.agentEdge.to_id);
    assert.equal(savedNodes.get(ids.text)?.text, "上游更新后的正文");
    assert.equal([...savedEdges.values()].some(edge => edge.from === ids.second && edge.to === ids.text), false);
    assert.equal([...savedEdges.values()].some(edge => edge.from === restored.agentEdge.from_id && edge.to === restored.agentEdge.to_id), true);
    await boot();
    await page.evaluate(board => openCanvasBoardFromHistory(board), {
      ...restored.board, nodes: [...savedNodes.values()], connections: [...savedEdges.values()], revision,
    });
    const reopened = await page.evaluate(({ text, image }) => ({
      source: getCanvasTextValue(ensureCanvasNodeMounted(text)),
      prompt: getCanvasGenerationPrompt(ensureCanvasNodeMounted(image), "保留下游草稿"),
      refs: getCanvasIncomingRefs(text).length,
      mentions: readCanvasPromptMentions(ensureCanvasNodeMounted(text)).map(ref => ref.label),
    }), ids);
    assert.deepEqual(reopened, { source: "上游更新后的正文", prompt: "上游更新后的正文\n\n保留下游草稿", refs: 1,
      mentions: ["@图片1", "@图片2"] });
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ chats: chats.length, imageBytes: originals.map(file => fs.statSync(file).size), revision, slots, generation, agentEdge: restored.agentEdge, reopened, errors }));
  } finally {
    await browser.close();
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
