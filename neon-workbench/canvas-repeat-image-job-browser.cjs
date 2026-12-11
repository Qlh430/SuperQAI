const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
process.env.AI_OS_TEST_URL ||= "http://127.0.0.1:33200";
process.env.QA_RUNTIME_ROOT ||= path.resolve(__dirname, "../../AI-OS-Preview-Staging/video-hover-icon-centered-20261023-stage-r1/resources/app");
const { openFixture } = require("./dom-scaling-test-support.cjs");
const { buildCanvasScript } = require("./canvas-script-build.cjs");
const evidence = path.resolve(__dirname, "../.design/gemini-repeat-20261211");
const model = { id: "gemini-nano-banana-3", modelId: "gemini-nano-banana-3", providerId: "qa-apimart", providerName: "APIMART QA",
  providerProtocol: "openai", providerHost: "api.apimart.ai", modelProtocol: "gemini", platform: "openai", capabilities: ["image.generate", "image.edit"],
  imageParameters: { mode: "ratio-resolution", ratios: ["3:2"], resolutions: ["1"], defaultSize: "3:2", defaultResolution: "1" } };
const image = path.join(__dirname, "test-fixtures/provider-reference.png");

async function main() {
  fs.mkdirSync(evidence, { recursive: true });
  const fixture = await openFixture({ width: 1440, height: 1000, async preparePage(page) {
    if (process.argv.includes("--source")) {
      const body = buildCanvasScript(path.join(__dirname, "design-sources"));
      await page.route("**/script.js?*", route => route.fulfill({ contentType: "text/javascript", body }));
    }
  } });
  const { page } = fixture;
  const ledger = [], jobs = new Map();
  let outcome = "completed";
  try {
    await page.route("**/output/qa-repeat-*.png", route => route.fulfill({ path: image, contentType: "image/png" }));
    await page.route("**/api/image-models*", route => route.fulfill({ json: {
      models: [model], candidates: [model], defaultModel: model.id, platforms: { [model.id]: "openai" }, resolutions: { [model.id]: ["1"] },
    } }));
    await page.route("**/api/image-jobs**", route => {
      const request = route.request();
      const pieces = new URL(request.url()).pathname.split("/").filter(Boolean);
      if (pieces.length === 2 && request.method() === "POST") {
        const body = request.postDataJSON();
        const id = `qa-image-${jobs.size + 1}`;
        const job = { id, state: "queued", model: body.model, boardId: body.board_id, nodeId: body.node_id };
        jobs.set(id, { job, outcome });
        ledger.push({ method: "POST", id, body });
        return route.fulfill({ status: 202, json: { job } });
      }
      const id = pieces[2];
      const entry = jobs.get(id);
      ledger.push({ method: request.method(), id, recover: pieces[3] === "recover" });
      if (!entry) return route.fulfill({ status: 404, json: { error: "QA 未找到任务" } });
      if (entry.outcome === "poll" && pieces[3] !== "recover") {
        return route.fulfill({ status: 503, json: { error: "QA 状态接口暂不可用" } });
      }
      const { job } = entry;
      if (["429", "500", "timeout"].includes(entry.outcome)) {
        const timedOut = entry.outcome === "timeout";
        return route.fulfill({ json: { job: { ...job, state: timedOut ? "unknown" : "failed",
          code: timedOut ? "image_job_timeout_unknown" : entry.outcome === "429" ? "UPSTREAM_RATE_LIMIT" : "UPSTREAM_UNAVAILABLE",
          httpStatus: timedOut ? 0 : Number(entry.outcome), requestId: `qa-request-${entry.outcome}`,
          stage: "provider-submit", error: timedOut ? "QA 超时且受理状态待确认" : `QA 上游拒绝 ${entry.outcome}` } } });
      }
      return route.fulfill({ json: { job: { ...job, state: "completed",
        result: { model: job.model, data: [{ url: `/output/qa-repeat-${id}.png`, width: 1536, height: 1024 }] } } } });
    });
    const ids = await page.evaluate(async model => {
      await loadImageModels();
      const refs = [1, 2, 3].map(i => addCanvasImage(`/output/qa-repeat-ref-${i}.png`, `参考图${i}`, { x: -600, y: i * 320 }));
      const targets = [0, 1].map(i => {
        const node = addCanvasImageGeneratorNode({ x: i * 550, y: 0 }, { focus: false });
        const select = node.querySelector(".canvas-node-model");
        select.dataset.modelSelection = "exact";
        select.value = model;
        select.dispatchEvent(new Event("change", { bubbles: true }));
        for (const source of refs.slice(0, 2)) CanvasReferenceBridge.add({ targetNodeId: node.dataset.id, sourceNodeId: source.dataset.id });
        return node;
      });
      Object.assign(canvasState, { x: 450, y: 90, scale: 0.75 });
      applyCanvasTransformNow();
      selectCanvasNode(targets[0]);
      return { targets: targets.map(node => node.dataset.id), refs: refs.map(node => node.dataset.id) };
    }, model.id);
    const first = page.locator(`.canvas-node[data-id="${ids.targets[0]}"]`);
    const editor = first.getByRole("textbox", { name: "提示词", exact: true });
    await editor.fill("把 ");
    for (const i of [1, 2]) {
      await editor.press("End");
      await first.getByRole("button", { name: "@ 引用素材", exact: true }).click();
      const picker = page.locator(".flora-reference-picker.is-prompt-mention:visible");
      await picker.getByRole("button", { name: new RegExp(`参考图${i}`) }).click();
      await editor.press("End");
      await page.keyboard.insertText(i === 1 ? " 替换为 " : " 保持角度");
    }
    const run = (index, value) => {
      outcome = value;
      return page.evaluate(async ({ id, index }) => {
        const node = getCanvasNode(id) || ensureCanvasNodeMounted(id);
        if (index) node.querySelector(".canvas-node-prompt").value = "替换参考图";
        const result = await runCanvasImageEdit(node);
        return { ok: result?.ok, code: result?.code, jobId: node.dataset.imageJobId,
          state: node.dataset.imageJobState, busy: node.dataset.canvasGenerating === "true",
          status: getCanvasNodeStatusElement(node).textContent, result: node.dataset.resultSrc,
          history: FloraGenerationHistory.serialize(node).generationHistory.map(entry => entry.id) };
      }, { id: ids.targets[index], index });
    };
    const results = [];
    for (const value of ["completed", "completed", "completed", "429", "completed", "500", "completed", "poll", "completed"]) {
      results.push(await run(0, value));
      if (value === "500") await page.screenshot({ path: path.join(evidence, "33200-error-detail.png") });
    }
    assert.deepEqual(results.slice(0, 3).map(item => item.ok), [true, true, true]);
    assert.equal(new Set(results.slice(0, 3).map(item => item.jobId)).size, 3);
    assert.equal(results[2].history.length, 3);
    assert.match(results[3].status, /qa-request-429/);
    assert.match(results[5].status, /HTTP 500.*qa-request-500/);
    assert.deepEqual([results[4].ok, results[6].ok, results[8].ok], [true, true, true]);
    assert.equal(results[7].state, "task_pending");
    assert.match(results[7].status, /继续查询原任务/);
    assert.equal(results[7].jobId, results[8].jobId);
    assert.ok(results.every(item => !item.busy));
    const switched = await page.evaluate(({ target, refs }) => {
      const node = getCanvasNode(target);
      const materials = getCanvasIncomingReferenceMaterials(node.dataset.id);
      CanvasReferenceBridge.sort({ targetNodeId: node.dataset.id,
        fromKey: materials.find(ref => ref.sourceNodeId === refs[1]).key,
        toKey: materials.find(ref => ref.sourceNodeId === refs[0]).key, placement: "before",
      });
      return getCanvasImageReferenceSlots(node).map(ref => ref.sourceNodeId);
    }, { target: ids.targets[0], refs: ids.refs });
    assert.deepEqual(switched, ids.refs.slice(0, 2).reverse());
    assert.equal((await run(0, "completed")).ok, true);
    assert.equal((await run(1, "completed")).ok, true);
    await page.evaluate(({ target, refs }) => {
      CanvasReferenceBridge.remove({ targetNodeId: target, sourceNodeId: refs[0] });
      CanvasReferenceBridge.add({ targetNodeId: target, sourceNodeId: refs[2] });
    }, { target: ids.targets[0], refs: ids.refs });
    assert.equal((await run(0, "completed")).ok, true);
    const timeout = await run(1, "timeout");
    assert.equal(timeout.state, "unknown");
    const countBeforeBlocked = jobs.size;
    assert.equal((await run(1, "completed")).ok, false);
    assert.equal(jobs.size, countBeforeBlocked);
    const posts = ledger.filter(entry => entry.method === "POST" && !entry.recover);
    assert.equal(posts.length, 12);
    assert.ok(posts.every(({ body }) => body.size === "3:2" && body.resolution === "1k" && body.n === 1 && body.model === model.id));
    const urls = entry => entry.body.reference_images.map(ref => ref.url);
    for (const entry of posts.slice(0, 3)) {
      assert.deepEqual(urls(entry), ["/output/qa-repeat-ref-1.png", "/output/qa-repeat-ref-2.png"]);
      assert.match(entry.body.prompt, /图(?:片)?1/);
      assert.match(entry.body.prompt, /图(?:片)?2/);
    }
    assert.deepEqual(urls(posts[8]), ["/output/qa-repeat-ref-2.png", "/output/qa-repeat-ref-1.png"]);
    assert.deepEqual(urls(posts[10]), ["/output/qa-repeat-ref-2.png", "/output/qa-repeat-ref-3.png"]);
    assert.equal(ledger.filter(entry => entry.recover).length, 1);
    assert.deepEqual(fixture.errors, []);
    await page.screenshot({ path: path.join(evidence, "33200-repeat.png") });
    fs.writeFileSync(path.join(evidence, "browser-jobs.json"), JSON.stringify({ results, ledger, timeout }, null, 2));
    console.log(JSON.stringify({ posts: posts.length, blockedAfterUnknown: true, recoveredById: results[8].jobId, errors: fixture.errors, histories: results[8].history.length }));
  } finally {
    await fixture.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
