const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const test = require("node:test");
const os = require("node:os");
const { createImageJobManager } = require("../host-sources/app/image-job-manager");
const { createMediaProviderBridge } = require("../host-sources/app/media-provider-bridge");

const source = fs.readFileSync(path.join(__dirname, "design-sources/script-before-save-bridge.js"), "utf8");
const extract = name => source.match(new RegExp(`^(?:async )?function ${name}\\([^]*?^\\}`, "m"))[0];
function fixture(overrides = {}) {
  const node = { dataset: { id: "node", canvasEngine: "api", imageJobId: "new-job", imageJobState: "running" } };
  const context = {
    calls: 0, polls: 0, messages: [], node, CANVAS_IMAGE_JOB_ACTIVE_STATES: new Set(["running", "queued"]),
    CANVAS_IMAGE_JOB_POLL_MS: 1, IMAGE_JOBS_API_URL: "/api/image-jobs",
    isCanvasImageGenerator: () => true, getCanvasImagePendingDependency: () => null,
    getCanvasNodeStatusElement: () => ({ textContent: "失败：服务请求频率受限（Request ID: qa-429）" }),
    setCanvasNodeStatus: (_, message) => context.messages.push(message),
    waitForCanvasImageJobPoll: async () => {}, assertCanvasImageJobScope: () => {},
    syncCanvasImageJobProgress: () => { context.polls++; },
    runCanvasImageEditRequest: async () => { context.calls++; return { ok: true }; },
    recoverCanvasImageJob: async () => { context.recoveries++; return { state: "task_pending" }; },
    recoveries: 0,
    ...overrides,
  };
  vm.createContext(context);
  vm.runInContext("const canvasImageSubmissions = new WeakSet();", context);
  vm.runInContext(["syncCanvasImageDependencyStatus", "waitForCanvasImageJob", "runCanvasImageEdit"].map(extract).join("\n"), context);
  return context;
}

test("rollback refresh leaves the precise failure and request ID visible", () => {
  const context = fixture();
  context.node.dataset.imageDependencyState = "failed";
  context.syncCanvasImageDependencyStatus(context.node);
  assert.deepEqual(context.messages, []);
});

test("polling an older job cannot update or unlock the current run", async () => {
  const context = fixture({ fetch: async () => ({ ok: true, json: async () => ({ job: { id: "old-job", state: "completed" } }) }) });
  await assert.rejects(context.waitForCanvasImageJob("old-job", context.node), { code: "scope_mismatch" });
  assert.equal(context.polls, 0);
});

test("an in-flight or recoverable job cannot be submitted again", async () => {
  const context = fixture();
  assert.equal((await context.runCanvasImageEdit(context.node)).ok, false);
  context.node.dataset.imageJobState = "task_pending";
  assert.equal((await context.runCanvasImageEdit(context.node)).state, "task_pending");
  assert.equal(context.recoveries, 1);
  context.node.dataset.imageJobState = "failed";
  assert.equal((await context.runCanvasImageEdit(context.node)).ok, true);
  assert.equal(context.calls, 1);
});

test("a mapped APIMART edit keeps its remote ID after poll 500 and recovers without a second submit", async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "bendo-image-job-"));
  const remote = { protocol: "apimart:0123456789abcdef0123", taskId: "remote-1", providerId: "qa",
    modelId: "gemini-nano-banana-3", baseUrl: "https://api.apimart.ai/v1", intent: "image.edit" };
  const transitions = [];
  const result = { status: 200, body: { data: [{ url: "/output/recovered.png" }] } };
  const { editImage } = createMediaProviderBridge({ executor: {
    async execute({ options, input, intent }) {
      assert.equal(intent, "image.edit");
      assert.deepEqual(options.resumeTask, remote);
      assert.equal(input.inputImages, undefined);
      transitions.push("query");
      return result;
    },
  } });
  const manager = createImageJobManager({ filePath: path.join(work, "jobs.json"),
    async execute(payload, context) {
      transitions.push("submit");
      context.report("running", { remoteTask: remote });
      return { status: 502, body: { code: "UPSTREAM_UNAVAILABLE", error: "查询 HTTP 500", stage: "provider-query", httpStatus: 500, requestId: "qa-500" } };
    },
    recoverTask: task => editImage({ prompt: "查询原任务", options: { resumeTask: task } }),
  });
  try {
    const { id } = manager.create({ model: remote.modelId });
    await new Promise(resolve => setImmediate(resolve));
    const pending = manager.get(id);
    assert.equal(pending.state, "task_pending");
    assert.equal(pending.canResume, true);
    assert.equal(pending.requestId, "qa-500");
    assert.equal(pending.httpStatus, 500);
    const [recovered, duplicate] = await Promise.all([manager.recover(id), manager.recover(id)]);
    assert.deepEqual(recovered, duplicate);
    assert.equal(recovered.state, "completed");
    assert.deepEqual(transitions, ["submit", "query"]);
  } finally {
    fs.rmSync(path.join(work, "jobs.json"), { force: true });
    fs.rmdirSync(work);
  }
});
