"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = path.resolve(__dirname, "..");

function copyIntoTempHarness(tmpDir) {
  const hostApp = path.join(root, "host-sources", "app");
  const designSrc = path.join(root, "neon-workbench", "design-sources");
  const hostFiles = [
    "image-resolution-rules.js",
    "protocol-contracts.js",
    "model-capabilities.js",
    "media-image-contract.js",
    "provider-response-errors.js",
    "outbound-fetch.js",
    "outbound-route-policy.js",
    "media-provider-bridge.js",
    "media-task-service.js",
    "api-video-http-service.js",
    "api-video-task-service.js",
    "provider-catalog-service.js",
    "provider-catalog-health.js",
    "image-model-rules.js",
  ];
  const designFiles = [
    "midjourney-parameter-rules.js",
    "provider-model-rules.js",
    "provider-protocol-registry.js",
    "media-protocol-adapters.js",
    "provider-protocol-engine.js",
    "image-model-picker.js",
  ];
  for (const file of hostFiles) {
    const src = path.join(hostApp, file);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(tmpDir, file));
  }
  for (const file of designFiles) {
    fs.copyFileSync(path.join(designSrc, file), path.join(tmpDir, file));
  }
}

function makeJsonResponse(body, status = 200) {
  const text = JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? "OK" : "Error",
    headers: new Headers({ "content-type": "application/json" }),
    text: async () => text,
    json: async () => body,
  };
}

test("protocol registry & inference map APIMart and api.seedance.nz Seedance models cleanly", t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bendo-video-proto-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  copyIntoTempHarness(tmpDir);

  const { createProtocolRegistry } = require(path.join(tmpDir, "provider-protocol-registry.js"));
  const { createMediaProtocolAdapters } = require(path.join(tmpDir, "media-protocol-adapters.js"));
  const adapters = createMediaProtocolAdapters();
  const registry = createProtocolRegistry({ adapters });

  const apimartCfg = registry.inferModelConfiguration(
    { id: "seedance-2.5" },
    { protocol: "openai", baseUrl: "https://api.apimart.ai/v1" },
  );
  assert.equal(apimartCfg.protocol, "apimart-video");
  assert.deepEqual(apimartCfg.capabilities, ["video.generate"]);
  assert.equal(registry.isCompatible("openai", "apimart-video"), true);

  const nzCfg = registry.inferModelConfiguration(
    { id: "seedance-2.5-standard-t2v" },
    { protocol: "openai", baseUrl: "https://api.seedance.nz/v1" },
  );
  assert.equal(nzCfg.protocol, "openai-videos");
  assert.deepEqual(nzCfg.capabilities, ["video.generate"]);
  assert.equal(registry.isCompatible("openai", "openai-videos"), true);

  const apimartDesc = registry.describe("apimart-video", "model");
  assert.equal(apimartDesc.runnable, true);
  assert.equal(apimartDesc.asyncTask, true);
  assert.equal(apimartDesc.limitation, "");

  const openAiDesc = registry.describe("openai-videos", "model");
  assert.equal(openAiDesc.runnable, true);
  assert.equal(openAiDesc.asyncTask, true);
  assert.equal(openAiDesc.limitation, "");
});

test("videoProfileFor derives accurate dynamic parameters for Seedance 2.0, 2.5, 2.5-flash and cli:jimeng", t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bendo-video-profile-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  copyIntoTempHarness(tmpDir);

  const Rules = require(path.join(tmpDir, "image-resolution-rules.js"));

  const p25Apimart = Rules.videoProfileFor({ id: "seedance-2.5", modelProtocol: "apimart-video", providerHost: "https://api.apimart.ai/v1" });
  assert.equal(p25Apimart.family, "seedance-2.5");
  assert.deepEqual(p25Apimart.resolutions, ["480p", "720p", "1080p", "4k"]);
  assert.equal(p25Apimart.duration.max, 30);
  assert.equal(p25Apimart.duration.supportsAuto, true);
  assert.equal(p25Apimart.references.maxImages, 30);
  assert.equal(p25Apimart.references.maxVideos, 10);
  assert.equal(p25Apimart.references.maxAudios, 10);
  assert.equal(p25Apimart.controls.watermark, true);
  assert.equal(p25Apimart.controls.webSearch, true);
  assert.equal(p25Apimart.controls.localMediaUpload, "auto");

  const p25Flash = Rules.videoProfileFor({ id: "seedance-2.5-flash-t2v", modelProtocol: "openai-videos", providerHost: "https://api.seedance.nz/v1" });
  assert.equal(p25Flash.family, "seedance-2.5-flash");
  assert.deepEqual(p25Flash.resolutions, ["480p", "720p"]);
  assert.equal(p25Flash.references.maxImages, 10);
  assert.equal(p25Flash.controls.supportsAutoSuffixRouting, true);
  assert.equal(p25Flash.controls.localMediaUpload, "auto");

  const p20 = Rules.videoProfileFor({ id: "seedance-2.0", modelProtocol: "apimart-video" });
  assert.equal(p20.family, "seedance-2.0");
  assert.equal(p20.duration.max, 15);
  assert.equal(p20.references.maxImages, 9);
  assert.equal(p20.references.supportsAudioOnly, false);

  const pJimeng = Rules.videoProfileFor({ id: "seedance2.0_vip", providerProtocol: "cli:jimeng" });
  assert.equal(pJimeng.family, "jimeng");
  assert.equal(pJimeng.references.maxImages, 1);
  assert.equal(pJimeng.references.maxVideos, 0);
});

test("apimart-video adapter auto-uploads local image/video/audio via /v1/uploads/*, enforces constraints, and polls url[]", async t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bendo-apimart-video-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  copyIntoTempHarness(tmpDir);

  const { createMediaProtocolAdapters } = require(path.join(tmpDir, "media-protocol-adapters.js"));
  const adapters = createMediaProtocolAdapters();
  const provider = { id: "prov-apimart", baseUrl: "https://api.apimart.ai/v1", apiKey: "sk-test-apimart" };
  const model = { id: "seedance-2.5", protocol: "apimart-video" };

  // 1. First/last frame submission with local image -> auto-uploads via /v1/uploads/images?retention_days=3 so image_with_roles[0].url is https:// (never data:)
  const calls = [];
  let submittedTask = null;
  let uploadSeq = 0;
  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes("/v1/uploads/")) {
      uploadSeq += 1;
      calls.push({ kind: "upload", url: u, isFormData: init.body instanceof FormData });
      return makeJsonResponse({ url: `https://cdn.apimart.ai/uploads/ref_${uploadSeq}.bin`, retention_days: 3 });
    }
    calls.push({ kind: "api", url: u, method: init.method || "GET", body: init.body ? JSON.parse(init.body) : null });
    if (u.endsWith("/v1/videos/generations")) {
      return makeJsonResponse({ code: 200, data: [{ status: "submitted", task_id: "task_am_001" }] });
    }
    if (u.includes("/v1/tasks/task_am_001")) {
      return makeJsonResponse({
        code: 200,
        data: {
          id: "task_am_001",
          status: "completed",
          progress: 100,
          result: {
            videos: [{
              url: ["https://cdn.apimart.ai/output/clip_001.mp4"],
              last_frame_url: "https://cdn.apimart.ai/output/clip_001_last.jpg",
            }],
          },
        },
      });
    }
    throw new Error(`unexpected URL: ${url}`);
  };

  const submitRes = await adapters["apimart-video"].execute({
    provider,
    model,
    intent: "video.generate",
    input: {
      prompt: "把 @Image 1 过渡到 @Image 2",
      inputImages: [
        { url: "data:image/png;base64,AAAA", dataUrl: "data:image/png;base64,AAAA", blob: new Blob([Buffer.from("png")], { type: "image/png" }), filename: "first.png", role: "first_frame", local: true },
        { url: "https://cdn.example.com/end.jpg", role: "last_frame" },
      ],
    },
    params: {
      size: "16:9",
      resolution: "4k",
      duration: 12,
      generate_audio: true,
      output_format: "mov",
      return_last_frame: true,
      watermark: false,
      web_search: true,
      reference_mode: "first_last",
    },
    options: { onTaskSubmitted: task => { submittedTask = task; } },
    fetch: mockFetch,
  });

  assert.equal(submitRes.task_id, "task_am_001");
  assert.equal(uploadSeq, 1, "must upload local first_frame image via /v1/uploads/images?retention_days=3");
  assert.ok(calls[0].url.endsWith("/v1/uploads/images?retention_days=3"));
  assert.equal(calls[0].isFormData, true);
  assert.equal(submittedTask.protocol, "apimart-video");
  const submitCall = calls.find(c => c.url.endsWith("/v1/videos/generations"));
  assert.equal(submitCall.body.model, "seedance-2.5");
  assert.equal(submitCall.body.prompt, "把 @图片1 过渡到 @图片2");
  assert.equal(submitCall.body.size, "adaptive", "first/last frame must enforce adaptive size");
  assert.equal(submitCall.body.resolution, "4k");
  assert.equal(submitCall.body.duration, 12);
  assert.equal(submitCall.body.output_format, "mov");
  assert.deepEqual(submitCall.body.tools, [{ type: "web_search" }]);
  assert.deepEqual(submitCall.body.image_with_roles, [
    { url: "https://cdn.apimart.ai/uploads/ref_1.bin", role: "first_frame" },
    { url: "https://cdn.example.com/end.jpg", role: "last_frame" },
  ]);

  // 2. Local video & audio also auto-upload to /v1/uploads/videos and /v1/uploads/audios
  const multiRes = await adapters["apimart-video"].execute({
    provider,
    model,
    intent: "video.generate",
    input: {
      prompt: "参考 @视频1 与 @音频1",
      inputVideos: [{ url: "/output/local.mp4", sourceUrl: "/output/local.mp4", blob: new Blob([Buffer.from("mp4")], { type: "video/mp4" }), filename: "local.mp4", local: true }],
      inputAudios: [{ url: "/output/local.mp3", sourceUrl: "/output/local.mp3", blob: new Blob([Buffer.from("mp3")], { type: "audio/mpeg" }), filename: "local.mp3", local: true }],
    },
    params: { resolution: "720p", duration: 6 },
    fetch: mockFetch,
  });
  assert.equal(multiRes.task_id, "task_am_001");
  assert.ok(calls.some(c => c.kind === "upload" && c.url.endsWith("/v1/uploads/videos?retention_days=3")));
  assert.ok(calls.some(c => c.kind === "upload" && c.url.endsWith("/v1/uploads/audios?retention_days=3")));

  // 3. Resume poll parses videos[].url array + last_frame_url
  const pollRes = await adapters["apimart-video"].execute({
    provider,
    model,
    intent: "video.generate",
    options: { resumeTask: submittedTask },
    fetch: mockFetch,
  });
  assert.equal(pollRes.data[0].url, "https://cdn.apimart.ai/output/clip_001.mp4");
  assert.equal(pollRes.lastFrameUrl, "https://cdn.apimart.ai/output/clip_001_last.jpg");
});

test("openai-videos adapter (api.seedance.nz) auto-uploads local media, routes suffixes, translates tags, and polls status", async t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bendo-nz-video-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  copyIntoTempHarness(tmpDir);

  const { createMediaProtocolAdapters } = require(path.join(tmpDir, "media-protocol-adapters.js"));
  const adapters = createMediaProtocolAdapters();
  const provider = { id: "prov-nz", baseUrl: "https://api.seedance.nz/v1", apiKey: "sk-test-nz" };
  const model = { id: "seedance-2.5-standard-t2v", protocol: "openai-videos" };

  // 1. Strict suffix mode rejects image on -t2v before any upload/POST
  let strictCalls = 0;
  await assert.rejects(
    () => adapters["openai-videos"].execute({
      provider,
      model,
      intent: "video.generate",
      input: { prompt: "测试", inputImages: [{ url: "https://cdn.example.com/a.png" }] },
      params: { auto_route_suffix: false, duration: 5 },
      fetch: async () => { strictCalls += 1; return makeJsonResponse({}); },
    }),
    /文生视频（-t2v），不支持参考素材/,
  );
  assert.equal(strictCalls, 0);

  // 2. Auto suffix routing with 1 local image + 1 local video -> uploads both via /v1/files/upload, routes to -multi, uses metadata.content
  const calls = [];
  let uploadSeq = 0;
  let pollSeq = 0;
  let submittedTask = null;
  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith("/v1/files/upload")) {
      uploadSeq += 1;
      calls.push({ kind: "upload", url: u, isFormData: init.body instanceof FormData });
      return makeJsonResponse({ url: `https://tos.seedance.nz/tmp/file_${uploadSeq}.bin`, expires_in: 86400 });
    }
    if (u.endsWith("/v1/videos") && init.method === "POST") {
      const body = JSON.parse(init.body);
      calls.push({ kind: "submit", url: u, body });
      return makeJsonResponse({ id: "task_nz_888", object: "video", model: body.model, status: "queued", progress: 0 });
    }
    if (u.endsWith("/v1/videos/task_nz_888")) {
      pollSeq += 1;
      if (pollSeq === 1) {
        return makeJsonResponse({ id: "task_nz_888", status: "in_progress", progress: 55, metadata: { url: "" } });
      }
      return makeJsonResponse({
        id: "task_nz_888",
        status: "completed",
        progress: 100,
        metadata: { url: "https://tos.seedance.nz/out/final.mp4?X-Tos-Signature=abc", last_frame_url: "https://tos.seedance.nz/out/last.png" },
      });
    }
    throw new Error(`unexpected URL: ${u}`);
  };

  const submitRes = await adapters["openai-videos"].execute({
    provider,
    model,
    intent: "video.generate",
    input: {
      prompt: "把 @视频1 中的人物替换成 @图片1 中的人物",
      inputImages: [{ url: "/output/hero.png", sourceUrl: "/output/hero.png", blob: new Blob([Buffer.from("img")], { type: "image/png" }), filename: "hero.png", local: true }],
      inputVideos: [{ url: "/output/src.mp4", sourceUrl: "/output/src.mp4", blob: new Blob([Buffer.from("vid")], { type: "video/mp4" }), filename: "src.mp4", local: true }],
    },
    params: {
      auto_route_suffix: true,
      omni_reference_task_type: "edit",
      resolution: "1080p",
      size: "16:9",
      duration: 10,
      generate_audio: true,
      output_format: "mov",
      return_last_frame: true,
    },
    options: { onTaskSubmitted: task => { submittedTask = task; } },
    fetch: mockFetch,
  });

  assert.equal(submitRes.task_id, "task_nz_888");
  assert.equal(uploadSeq, 2, "must upload both local image and local video via /v1/files/upload");
  const submitCall = calls.find(c => c.kind === "submit");
  assert.equal(submitCall.body.model, "seedance-2.5-standard-multi");
  assert.equal(submitCall.body.prompt, "把 @Video 1 中的人物替换成 @Image 1 中的人物");
  assert.equal(submitCall.body.seconds, "-1", "edit mode enforces duration -1");
  assert.equal(submitCall.body.images, undefined, "multi mode must NOT send top-level images alongside metadata.content");
  assert.equal(submitCall.body.metadata.ratio, "adaptive", "edit mode enforces ratio adaptive");
  assert.equal(submitCall.body.metadata.omni_reference_task_type, "edit");
  assert.equal(submitCall.body.metadata.output_format, "mov");
  assert.deepEqual(submitCall.body.metadata.content, [
    { type: "image_url", image_url: { url: "https://tos.seedance.nz/tmp/file_1.bin" } },
    { type: "video_url", video_url: { url: "https://tos.seedance.nz/tmp/file_2.bin" } },
  ]);

  // 3. First poll returns in_progress 55%; second poll returns completed URL + last_frame_url
  const poll1 = await adapters["openai-videos"].execute({
    provider,
    model,
    intent: "video.generate",
    options: { resumeTask: submittedTask },
    fetch: mockFetch,
  });
  assert.deepEqual(poll1.data, []);
  assert.equal(poll1.progress.percent, 55);

  const poll2 = await adapters["openai-videos"].execute({
    provider,
    model,
    intent: "video.generate",
    options: { resumeTask: submittedTask },
    fetch: mockFetch,
  });
  assert.equal(poll2.data[0].url, "https://tos.seedance.nz/out/final.mp4?X-Tos-Signature=abc");
  assert.equal(poll2.lastFrameUrl, "https://tos.seedance.nz/out/last.png");
});

test("api-video-http-service validates reference limits and forwards multimodal inputs & parameters cleanly", async t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bendo-video-http-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  copyIntoTempHarness(tmpDir);

  const { createApiVideoHttpService } = require(path.join(tmpDir, "api-video-http-service.js"));
  const Rules = require(path.join(tmpDir, "image-resolution-rules.js"));

  const capturedBridgeInputs = [];
  const tasks = new Map();
  let responseOut = null;

  const service = createApiVideoHttpService({
    mediaTaskService: { set: (id, val) => tasks.set(id, val), get: id => tasks.get(id) },
    mediaProviderBridge: {
      generateVideo: async input => {
        capturedBridgeInputs.push(input);
        input.options.onTaskSubmitted({ protocol: "openai-videos", providerId: "p-nz", modelId: "seedance-2.5-standard-t2v", baseUrl: "https://api.seedance.nz/v1", taskId: "upstream-1" });
        return { data: [], task_id: "upstream-1" };
      },
    },
    taskService: { startPolling: () => true },
    readJson: async req => req.body,
    sendJson: (_res, status, body) => { responseOut = { status, body }; },
    getPublicProviderModelCatalog: () => ({
      models: [{
        id: "seedance-2.5-standard-t2v",
        modelId: "seedance-2.5-standard-t2v",
        providerId: "p-nz",
        providerProtocol: "openai",
        modelProtocol: "openai-videos",
        videoParameters: Rules.videoProfileFor({ id: "seedance-2.5-standard-t2v", modelProtocol: "openai-videos" }),
      }],
    }),
    findPublicProviderCatalogModel: (models, id) => models.find(m => m.id === id),
    imageReferenceToFile: async (_url, name) => ({ filename: name, blob: new Blob([Buffer.from("png")], { type: "image/png" }) }),
    mediaReferenceToFile: async (_url, name, kind) => ({ filename: name, blob: new Blob([Buffer.from(kind)], { type: kind === "audio" ? "audio/mpeg" : "video/mp4" }) }),
    cleanupTasks: () => {},
    isVideoMediaUrl: u => /\.mp4/i.test(u),
    saveRemoteVideo: async () => "/output/saved.mp4",
    registerVideoOutput: async () => {},
    providerExecutionHttpStatus: () => 400,
    formatErrorMessage: e => String(e?.message || e),
  });

  await service.handleSubmit({
    auth: { user: { id: "u1" } },
    body: {
      prompt: "参考 @视频1 与 @音频1 生成 20 秒电影镜头",
      modelId: "seedance-2.5-standard-t2v",
      aspect_ratio: "16:9",
      resolution: "1080p",
      duration: 20,
      generate_audio: true,
      output_format: "mov",
      omni_reference_task_type: "reference",
      return_last_frame: true,
      auto_route_suffix: true,
      reference_images: [{ url: "/output/f1.png", name: "f1.png", role: "reference_image" }],
      reference_videos: [{ url: "/output/v1.mp4", name: "v1.mp4" }],
      reference_audios: [{ url: "/output/a1.mp3", name: "a1.mp3" }],
    },
  }, {});

  assert.equal(responseOut.status, 202);
  assert.ok(responseOut.body.task_id);
  assert.equal(capturedBridgeInputs.length, 1);
  const req = capturedBridgeInputs[0];
  assert.equal(req.duration, 20);
  assert.equal(req.generate_audio, true);
  assert.equal(req.output_format, "mov");
  assert.equal(req.return_last_frame, true);
  assert.equal(req.inputImages.length, 1);
  assert.equal(req.inputVideos.length, 1);
  assert.equal(req.inputAudios.length, 1);
});

test("provider-protocol-engine resolves legacy video-adapter models cleanly across submit and resume polling", async t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bendo-video-engine-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  copyIntoTempHarness(tmpDir);

  const { createProtocolRegistry } = require(path.join(tmpDir, "provider-protocol-registry.js"));
  const { createMediaProtocolAdapters } = require(path.join(tmpDir, "media-protocol-adapters.js"));
  const { createProtocolEngine } = require(path.join(tmpDir, "provider-protocol-engine.js"));

  const registry = createProtocolRegistry({ adapters: createMediaProtocolAdapters() });
  const calls = [];
  const mockFetch = async (url, init = {}) => {
    const href = String(url);
    calls.push({ url: href, method: init.method || "GET" });
    if (href.includes("/v1/uploads/images")) {
      return makeJsonResponse({ url: "https://cdn.apimart.ai/uploads/legacy-ref.png", retention_days: 3 });
    }
    if (href.endsWith("/v1/videos/generations")) {
      return makeJsonResponse({ code: 200, data: [{ status: "submitted", task_id: "task_legacy_apimart_1" }] });
    }
    if (href.includes("/v1/tasks/task_legacy_apimart_1")) {
      return makeJsonResponse({
        code: 200,
        data: {
          id: "task_legacy_apimart_1",
          status: "completed",
          progress: 100,
          result: { videos: [{ url: ["https://cdn.apimart.ai/video/legacy_done.mp4"] }] },
        },
      });
    }
    if (href.endsWith("/v1/videos") && init.method === "POST") {
      return makeJsonResponse({ id: "task_legacy_nz_1", status: "queued" });
    }
    if (href.endsWith("/v1/videos/task_legacy_nz_1")) {
      return makeJsonResponse({ id: "task_legacy_nz_1", status: "completed", metadata: { url: "https://tos.seedance.nz/legacy_done.mp4" } });
    }
    throw new Error(`Unexpected URL: ${href}`);
  };

  const engine = createProtocolEngine({ registry, outboundFetch: mockFetch });

  // 1. Legacy saved APIMart video model with protocol: "video-adapter" on openai or apimart provider
  for (const platformProtocol of ["openai", "apimart"]) {
    const provider = {
      id: `p-apimart-${platformProtocol}`,
      protocol: platformProtocol,
      baseUrl: "https://api.apimart.ai/v1",
      apiKey: "sk-test",
    };
    const legacyModel = {
      id: "seedance-2.0",
      modelId: "seedance-2.0",
      type: "video",
      protocol: "video-adapter",
      capabilities: ["video.generate"],
    };
    const execution = engine.describeExecution(provider, legacyModel, "video.generate");
    assert.equal(execution.runtimeProtocol, "apimart-video");
    assert.equal(execution.runnable, true);

    let savedResume = null;
    const submitted = await engine.execute(
      provider,
      legacyModel,
      "video.generate",
      {
        prompt: "一个男人走进画面，爬上梯子摘苹果",
        inputImages: [{ url: "data:image/png;base64,iVBORw0KGgo=", role: "first_frame", local: true, filename: "apple.png" }],
      },
      { resolution: "480p", size: "adaptive", duration: 5 },
      { onTaskSubmitted: task => { savedResume = task; } },
    );
    assert.equal(submitted.task_id, "task_legacy_apimart_1");
    assert.equal(savedResume?.protocol, "apimart-video");

    // Resume must NOT throw "原任务的 API 配置已变更"
    const polled = await engine.execute(
      provider,
      legacyModel,
      "video.generate",
      { prompt: "一个男人走进画面，爬上梯子摘苹果" },
      {},
      { resumeTask: savedResume },
    );
    assert.equal(polled.data[0].url, "https://cdn.apimart.ai/video/legacy_done.mp4");
  }

  // 2. Legacy saved seedance.nz video model with protocol: "video-adapter"
  const nzProvider = { id: "p-nz", protocol: "openai", baseUrl: "https://api.seedance.nz/v1", apiKey: "sk-nz" };
  const nzLegacyModel = { id: "seedance-2.5-standard-t2v", type: "video", protocol: "video-adapter", capabilities: ["video.generate"] };
  let nzResume = null;
  const nzSubmit = await engine.execute(
    nzProvider,
    nzLegacyModel,
    "video.generate",
    { prompt: "测试文生视频" },
    { resolution: "720p", size: "16:9", duration: 5 },
    { onTaskSubmitted: task => { nzResume = task; } },
  );
  assert.equal(nzSubmit.task_id, "task_legacy_nz_1");
  assert.equal(nzResume?.protocol, "openai-videos");
  const nzPoll = await engine.execute(
    nzProvider,
    nzLegacyModel,
    "video.generate",
    { prompt: "测试文生视频" },
    {},
    { resumeTask: nzResume },
  );
  assert.equal(nzPoll.data[0].url, "https://tos.seedance.nz/legacy_done.mp4");
});

test("video tasks persist immediately with board/node metadata, recover across restart, sync history jobs, and list for board reconciliation", async t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bendo-video-persist-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  copyIntoTempHarness(tmpDir);

  const { createMediaTaskService } = require(path.join(tmpDir, "media-task-service.js"));
  const { createApiVideoTaskService } = require(path.join(tmpDir, "api-video-task-service.js"));
  const { createApiVideoHttpService } = require(path.join(tmpDir, "api-video-http-service.js"));
  const Rules = require(path.join(tmpDir, "image-resolution-rules.js"));

  const tasksFile = path.join(tmpDir, "api-video-tasks.json");
  const syncedJobs = [];
  const registeredOutputs = [];

  // --- Process 1: Submit task (and simulate transient poll failure while upstream task exists) ---
  const store1 = createMediaTaskService({ filePath: tasksFile, fs });
  t.after(() => store1.dispose());

  let pollMode = "transient_error";
  const bridge1 = {
    generateVideo: async input => {
      if (input.options?.resumeTask) {
        if (pollMode === "transient_error") {
          throw Object.assign(new Error("临时网络抖动"), { code: "UPSTREAM_PROTOCOL", retryable: false });
        }
        return { data: [{ url: "https://cdn.apimart.ai/video/recovered.mp4" }], progress: { percent: 100, status: "completed" } };
      }
      input.options.onTaskSubmitted({
        protocol: "apimart-video",
        providerId: "p-apimart",
        modelId: "seedance-2.0",
        baseUrl: "https://api.apimart.ai/v1",
        taskId: "upstream_persist_001",
      });
      return { data: [], task_id: "upstream_persist_001" };
    },
  };

  const taskService1 = createApiVideoTaskService({
    mediaTaskService: store1,
    mediaProviderBridge: bridge1,
    updateTask: (id, patch) => store1.update(id, patch),
    isVideoMediaUrl: u => /\.mp4/i.test(u),
    saveRemoteVideo: async () => "/output/store-recovered-video.mp4",
    registerVideoOutput: async (userId, url, ctx) => { registeredOutputs.push({ userId, url, ctx }); },
    syncVideoJobResource: async task => { syncedJobs.push({ id: task.id, status: task.status, videos: task.videos, boardId: task.boardId, nodeId: task.nodeId }); },
    waitForAbortableDelay: async () => {},
    formatErrorMessage: e => String(e?.message || e),
    sendJson: (_res, status, body) => ({ status, body }),
    pollMs: 10,
    taskTimeoutMs: 500,
    watchMs: 60_000,
    watchMaxMs: 3_600_000,
  });

  let submitOut = null;
  const http1 = createApiVideoHttpService({
    mediaTaskService: store1,
    mediaProviderBridge: bridge1,
    taskService: taskService1,
    readJson: async req => req.body,
    sendJson: (_res, status, body) => { submitOut = { status, body }; },
    getPublicProviderModelCatalog: () => ({
      models: [{
        id: "seedance-2.0",
        modelId: "seedance-2.0",
        providerId: "p-apimart",
        providerProtocol: "openai",
        modelProtocol: "apimart-video",
        videoParameters: Rules.videoProfileFor({ id: "seedance-2.0", modelProtocol: "apimart-video" }),
      }],
    }),
    findPublicProviderCatalogModel: (models, id) => models.find(m => m.id === id),
    imageReferenceToFile: async (_u, n) => ({ filename: n, blob: new Blob([Buffer.from("x")], { type: "image/png" }) }),
    cleanupTasks: () => {},
    isVideoMediaUrl: u => /\.mp4/i.test(u),
    saveRemoteVideo: async () => "/output/store-recovered-video.mp4",
    registerVideoOutput: async () => {},
    syncVideoJobResource: async task => { syncedJobs.push({ id: task.id, status: task.status, videos: task.videos, boardId: task.boardId, nodeId: task.nodeId }); },
    providerExecutionHttpStatus: () => 400,
    formatErrorMessage: e => String(e?.message || e),
  });

  await http1.handleSubmit({
    auth: { user: { id: "u-owner" } },
    body: {
      prompt: "一个男人走进画面摘苹果",
      modelId: "seedance-2.0",
      boardId: "board-888",
      nodeId: "node-video-2",
    },
  }, {});

  assert.equal(submitOut.status, 202);
  const taskId = submitOut.body.task_id;
  // Must already be persisted on disk immediately (even before 400ms debounce)
  assert.equal(fs.existsSync(tasksFile), true);
  const persistedAfterSubmit = JSON.parse(fs.readFileSync(tasksFile, "utf8"));
  assert.equal(persistedAfterSubmit[taskId].boardId, "board-888");
  assert.equal(persistedAfterSubmit[taskId].nodeId, "node-video-2");
  // History video_job must be synced immediately on submit
  assert.equal(syncedJobs[0].status, "running");
  assert.equal(syncedJobs[0].boardId, "board-888");

  // Wait briefly for first poll to hit transient_error -> must downgrade to pending (NOT terminal failed)
  await new Promise(r => setTimeout(r, 40));
  const afterTransient = store1.get(taskId);
  assert.equal(afterTransient.status, "pending");
  assert.equal(afterTransient.terminalFailure, false);
  store1.dispose();

  // --- Process 2: Simulate full BenDo restart -> restore + complete + board list reconciliation ---
  pollMode = "success";
  const store2 = createMediaTaskService({ filePath: tasksFile, fs });
  t.after(() => store2.dispose());
  const restoredIds = [];
  store2.restoreApiVideoTasks({ onRestore: id => restoredIds.push(id) });
  assert.deepEqual(restoredIds, [taskId]);

  let listOut = null;
  const taskService2 = createApiVideoTaskService({
    mediaTaskService: store2,
    mediaProviderBridge: bridge1,
    updateTask: (id, patch) => store2.update(id, patch),
    isVideoMediaUrl: u => /\.mp4/i.test(u),
    saveRemoteVideo: async () => "/output/store-recovered-video.mp4",
    registerVideoOutput: async (userId, url, ctx) => { registeredOutputs.push({ userId, url, ctx }); },
    syncVideoJobResource: async task => { syncedJobs.push({ id: task.id, status: task.status, videos: task.videos, boardId: task.boardId, nodeId: task.nodeId }); },
    waitForAbortableDelay: async () => {},
    formatErrorMessage: e => String(e?.message || e),
    sendJson: (_res, status, body) => { listOut = { status, body }; },
    pollMs: 10,
    taskTimeoutMs: 500,
    watchMs: 60_000,
    watchMaxMs: 3_600_000,
  });

  await taskService2.runTask(taskId, store2.get(taskId).resume);
  assert.equal(store2.get(taskId).status, "success");
  assert.deepEqual(store2.get(taskId).videos, ["/output/store-recovered-video.mp4"]);
  assert.equal(registeredOutputs[0].ctx.boardId, "board-888");
  assert.equal(registeredOutputs[0].ctx.nodeId, "node-video-2");
  assert.equal(registeredOutputs[0].ctx.prompt, "一个男人走进画面摘苹果");

  // Reopening board-888 calls GET /api/videos/tasks?boardId=board-888 and receives the completed result
  taskService2.handleListTasks({
    auth: { user: { id: "u-owner" } },
    url: "/api/videos/tasks?boardId=board-888",
    headers: { host: "127.0.0.1:3199" },
  }, {});
  assert.equal(listOut.status, 200);
  assert.equal(listOut.body.tasks.length, 1);
  assert.equal(listOut.body.tasks[0].id, taskId);
  assert.equal(listOut.body.tasks[0].status, "success");
  assert.equal(listOut.body.tasks[0].nodeId, "node-video-2");
  assert.deepEqual(listOut.body.tasks[0].videos, ["/output/store-recovered-video.mp4"]);

  // Other users must NOT see this user's tasks
  taskService2.handleListTasks({
    auth: { user: { id: "u-other" } },
    url: "/api/videos/tasks?boardId=board-888",
    headers: { host: "127.0.0.1:3199" },
  }, {});
  assert.equal(listOut.body.tasks.length, 0);
});

test("ImageModelPicker classifies image & video series and strips provider suffix for clean model titles", async t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bendo-picker-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  copyIntoTempHarness(tmpDir);

  const Picker = require(path.join(tmpDir, "image-model-picker.js"));
  const Rules = require(path.join(tmpDir, "image-resolution-rules.js"));

  assert.equal(Picker.primaryName({ displayName: "seedance-2.0-mini · APIMART", providerName: "APIMART" }), "seedance-2.0-mini");
  assert.equal(Picker.primaryName({ modelId: "seedance-2.5-standard-t2v", displayName: "seedance-2.5-standard-t2v · ZZAI", providerName: "ZZAI" }), "seedance-2.5-standard-t2v");

  const videoCatalog = Picker.normalizeCatalog([
    { id: "v1", modelId: "seedance-2.5", providerId: "p1", providerName: "APIMart", capabilities: ["video.generate"], videoParameters: Rules.videoProfileFor({ id: "seedance-2.5", modelProtocol: "apimart-video" }) },
    { id: "v2", modelId: "jimeng-video-3.0", providerId: "p2", providerName: "即梦 CLI", providerProtocol: "cli:jimeng", capabilities: ["video.generate"], videoParameters: Rules.videoProfileFor({ id: "jimeng-video-3.0", providerProtocol: "cli:jimeng" }) },
    { id: "v3", modelId: "kling-v2-master", providerId: "p1", providerName: "APIMart", capabilities: ["video.generate"] },
  ], "video");
  assert.equal(videoCatalog.length, 3);
  assert.equal(videoCatalog[0].family, "Seedance");
  assert.equal(videoCatalog[0].primaryName, "seedance-2.5");
  assert.ok(videoCatalog[0].badges.includes("有声"));
  assert.equal(videoCatalog[1].family, "即梦");
  assert.equal(videoCatalog[2].family, "可灵 Kling");

  const imageCatalog = Picker.normalizeCatalog([
    { id: "i1", modelId: "seedream-5-0-pro", providerId: "p1", providerName: "APIMart", capabilities: ["image.generate", "image.edit"], resolutions: ["2K", "4K"] },
    { id: "i2", modelId: "gpt-image-2", providerId: "p1", providerName: "APIMart", capabilities: ["image.generate"] },
    { id: "i3", modelId: "gemini-nano-banana-3", providerId: "p2", providerName: "ZZAI", capabilities: ["image.generate", "image.edit"] },
    { id: "i4", modelId: "midjourney-v7", providerId: "p1", providerName: "APIMart", modelProtocol: "midjourney", capabilities: ["image.generate"] },
  ], "image");
  assert.deepEqual(imageCatalog.map(m => m.family), ["Seedream", "GPT Image", "Nano Banana", "Midjourney"]);
});

test("multimodal @ mentions normalize @图1/@图片2/@视频1/@音频1 and submit reference_mode=reference to APIMart & api.seedance.nz", async t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bendo-video-mention-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  copyIntoTempHarness(tmpDir);

  const { createMediaProtocolAdapters } = require(path.join(tmpDir, "media-protocol-adapters.js"));
  const adapters = createMediaProtocolAdapters({});

  // 1. APIMart: 2 images mentioned with @图1 and @图片2 -> image_urls (NOT image_with_roles) + normalized zh tags
  const apimartBodies = [];
  const apimartFetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes("/v1/videos/generations")) {
      apimartBodies.push(JSON.parse(init.body));
      return { ok: true, status: 200, headers: new Headers({ "content-type": "application/json" }), text: async () => JSON.stringify({ data: [{ task_id: "am_ref_1" }] }) };
    }
    throw new Error(`Unexpected APIMart URL: ${u}`);
  };
  await adapters["apimart-video"].execute({
    provider: { id: "p-am", protocol: "apimart", baseUrl: "https://api.apimart.ai", apiKey: "k-am" },
    model: { id: "doubao-seedance-2-5", modelId: "doubao-seedance-2-5", modelProtocol: "apimart-video" },
    intent: "video.generate",
    input: {
      prompt: "让 @图1 的人物拿着 @图片2 的产品，参考 @视频1 运镜并配上 @音频1",
      inputImages: [
        { url: "https://cdn.example.com/a.png", role: "reference_image" },
        { url: "https://cdn.example.com/b.png", role: "reference_image" },
      ],
      inputVideos: [{ url: "https://cdn.example.com/c.mp4" }],
      inputAudios: [{ url: "https://cdn.example.com/d.mp3" }],
    },
    params: { reference_mode: "reference", resolution: "720p", size: "16:9", duration: 6 },
    options: { onTaskSubmitted: () => {} },
    fetch: apimartFetch,
  });
  assert.equal(apimartBodies.length, 1);
  assert.equal(apimartBodies[0].prompt, "让 @图片1 的人物拿着 @图片2 的产品，参考 @视频1 运镜并配上 @音频1");
  assert.deepEqual(apimartBodies[0].image_urls, ["https://cdn.example.com/a.png", "https://cdn.example.com/b.png"]);
  assert.equal(apimartBodies[0].image_with_roles, undefined);
  assert.deepEqual(apimartBodies[0].video_urls, ["https://cdn.example.com/c.mp4"]);
  assert.deepEqual(apimartBodies[0].audio_urls, ["https://cdn.example.com/d.mp3"]);

  // 2. api.seedance.nz: ONLY 2 mentioned images (no video/audio) with reference_mode=reference -> routes to -multi + metadata.content + @Image 1/@Image 2
  const nzBodies = [];
  const nzFetch = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith("/v1/videos")) {
      nzBodies.push(JSON.parse(init.body));
      return { ok: true, status: 200, headers: new Headers({ "content-type": "application/json" }), text: async () => JSON.stringify({ id: "nz_ref_1", status: "queued" }) };
    }
    throw new Error(`Unexpected NZ URL: ${u}`);
  };
  await adapters["openai-videos"].execute({
    provider: { id: "p-nz", protocol: "openai", baseUrl: "https://api.seedance.nz/v1", apiKey: "k-nz" },
    model: { id: "seedance-2.0-discount-multi", modelId: "seedance-2.0-discount-multi", modelProtocol: "openai-videos" },
    intent: "video.generate",
    input: {
      prompt: "@图1 中的人物走到 @图片2 的场景中",
      inputImages: [
        { url: "https://cdn.example.com/a.png", role: "reference_image" },
        { url: "https://cdn.example.com/b.png", role: "reference_image" },
      ],
    },
    params: { reference_mode: "reference", auto_route_suffix: true, resolution: "720p", size: "16:9", duration: 5 },
    options: { onTaskSubmitted: () => {} },
    fetch: nzFetch,
  });
  assert.equal(nzBodies.length, 1);
  assert.equal(nzBodies[0].model, "seedance-2.0-discount-multi");
  assert.equal(nzBodies[0].prompt, "@Image 1 中的人物走到 @Image 2 的场景中");
  assert.equal(nzBodies[0].images, undefined);
  assert.deepEqual(nzBodies[0].metadata.content, [
    { type: "image_url", image_url: { url: "https://cdn.example.com/a.png" } },
    { type: "image_url", image_url: { url: "https://cdn.example.com/b.png" } },
  ]);
});

test("terminal UPSTREAM_TASK_FAILED stops polling immediately (never swallowed as pending) and -discount-multi keeps multi mode", async t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bendo-video-termfail-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  copyIntoTempHarness(tmpDir);

  const Rules = require(path.join(tmpDir, "image-resolution-rules.js"));
  const { createMediaProtocolAdapters } = require(path.join(tmpDir, "media-protocol-adapters.js"));
  const { createMediaTaskService } = require(path.join(tmpDir, "media-task-service.js"));
  const { createApiVideoTaskService } = require(path.join(tmpDir, "api-video-task-service.js"));

  // 1. -discount-multi supports official suffix routing (-t2v / -i2v / -multi) when autoRoute is enabled
  const discountI2v = Rules.resolveSeedanceOpenAiVideoModel("seedance-2.5-discount-multi", { images: [{ url: "https://cdn.example.com/a.png" }], autoRoute: true });
  assert.equal(discountI2v.modelId, "seedance-2.5-discount-i2v");
  assert.equal(discountI2v.mode, "i2v");
  const discountT2v = Rules.resolveSeedanceOpenAiVideoModel("seedance-2.5-discount-multi", { images: [], autoRoute: true });
  assert.equal(discountT2v.modelId, "seedance-2.5-discount-t2v");
  assert.equal(discountT2v.mode, "t2v");
  const discountMultiPinned = Rules.resolveSeedanceOpenAiVideoModel("seedance-2.5-discount-multi", { images: [{ url: "https://cdn.example.com/a.png" }], autoRoute: false });
  assert.equal(discountMultiPinned.modelId, "seedance-2.5-discount-multi");
  assert.equal(discountMultiPinned.mode, "multi");

  // 2. openai-videos extracts fail_reason / nested error cleanly and throws UPSTREAM_TASK_FAILED with terminalFailure
  const adapters = createMediaProtocolAdapters({});
  let pollCount = 0;
  const failMsg = "提示词未通过内容审核。原因：第 2 张参考图涉及真人明星。";
  const mockFetch = async () => {
    pollCount += 1;
    return {
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "application/json" }),
      text: async () => JSON.stringify({ id: "task_fail_1", status: "failed", fail_reason: failMsg }),
    };
  };

  const taskStore = createMediaTaskService({ filePath: path.join(tmpDir, "api-video-tasks.json") });
  const taskId = "local-fail-task-1";
  const resumeCtx = {
    userId: "u1",
    prompt: "测试内容审核失败",
    providerId: "p-nz",
    modelId: "seedance-2.5-discount-multi",
    boardId: "b1",
    nodeId: "n1",
    resumeTask: { protocol: "openai-videos", providerId: "p-nz", modelId: "seedance-2.5-discount-multi", baseUrl: "https://api.seedance.nz", taskId: "task_fail_1" },
  };
  taskStore.set(taskId, { id: taskId, type: "api-video", status: "running", progress: 10, message: "正在生成", error: "", boardId: "b1", nodeId: "n1", modelId: "seedance-2.5-discount-multi", prompt: "测试", videos: [], resume: resumeCtx });

  const syncedJobs = [];
  const taskService = createApiVideoTaskService({
    mediaTaskService: taskStore,
    mediaProviderBridge: {
      generateVideo: async ({ options }) => adapters["openai-videos"].execute({
        provider: { id: "p-nz", protocol: "openai", baseUrl: "https://api.seedance.nz", apiKey: "k" },
        model: { id: "seedance-2.5-discount-multi", modelId: "seedance-2.5-discount-multi", modelProtocol: "openai-videos" },
        intent: "video.generate",
        options,
        fetch: mockFetch,
      }),
    },
    updateTask: (id, patch) => {
      const cur = taskStore.get(id);
      const next = { ...cur, ...patch, updated_at: Date.now() };
      taskStore.set(id, next);
      return next;
    },
    isVideoMediaUrl: u => /\.mp4/i.test(u),
    saveRemoteVideo: async () => "/output/unused.mp4",
    registerVideoOutput: async () => {},
    syncVideoJobResource: task => syncedJobs.push({ status: task.status, error: task.error }),
    waitForAbortableDelay: async () => {},
    formatErrorMessage: err => String(err?.message || err),
    sendJson: () => {},
    pollMs: 5,
    taskTimeoutMs: 5000,
    watchMs: 10,
    watchMaxMs: 50,
  });

  taskService.startPolling(taskId, resumeCtx);
  await new Promise(resolve => setTimeout(resolve, 120));

  assert.equal(pollCount, 1, "Must stop immediately on the 1st UPSTREAM_TASK_FAILED poll, never loop");
  const finalTask = taskStore.get(taskId);
  assert.equal(finalTask.status, "failed");
  assert.equal(finalTask.terminalFailure, true);
  assert.equal(finalTask.error, failMsg);
  assert.ok(finalTask.message.includes(failMsg));
  assert.ok(syncedJobs.some(j => j.status === "failed" && j.error === failMsg));
});

test("generation modes t2v and first_last map cleanly to both APIMart and api.seedance.nz -discount-multi", async t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bendo-video-genmodes-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  copyIntoTempHarness(tmpDir);

  const { createMediaProtocolAdapters } = require(path.join(tmpDir, "media-protocol-adapters.js"));
  const adapters = createMediaProtocolAdapters({});

  const nzBodies = [];
  const nzFetch = async (_url, init = {}) => {
    nzBodies.push(JSON.parse(init.body));
    return { ok: true, status: 200, headers: new Headers({ "content-type": "application/json" }), text: async () => JSON.stringify({ id: `nz_mode_${nzBodies.length}`, status: "queued" }) };
  };

  // 1. first_last on seedance-2.5-discount-multi -> routes to seedance-2.5-discount-i2v with top-level images[] per https://api.seedance.nz/docs/
  await adapters["openai-videos"].execute({
    provider: { id: "p-nz", protocol: "openai", baseUrl: "https://api.seedance.nz/v1", apiKey: "k-nz" },
    model: { id: "seedance-2.5-discount-multi", modelId: "seedance-2.5-discount-multi", modelProtocol: "openai-videos" },
    intent: "video.generate",
    input: {
      prompt: "镜头平滑过渡",
      inputImages: [
        { url: "https://cdn.example.com/start.png", role: "first_frame" },
        { url: "https://cdn.example.com/end.png", role: "last_frame" },
      ],
    },
    params: { reference_mode: "first_last", auto_route_suffix: true, resolution: "720p", size: "16:9", duration: 5, output_format: "mp4", return_last_frame: false },
    options: { onTaskSubmitted: () => {} },
    fetch: nzFetch,
  });
  assert.equal(nzBodies[0].model, "seedance-2.5-discount-i2v");
  assert.deepEqual(nzBodies[0].images, ["https://cdn.example.com/start.png", "https://cdn.example.com/end.png"]);
  assert.equal(nzBodies[0].metadata.content, undefined);
  assert.equal(nzBodies[0].metadata.ratio, "adaptive", "discount-i2v must lock ratio=adaptive (比例跟随首帧)");
  assert.equal(nzBodies[0].metadata.output_format, undefined, "default mp4 must not be sent unnecessarily on i2v");
  assert.equal(nzBodies[0].metadata.return_last_frame, undefined, "default return_last_frame=false must be omitted");

  // 1b. Transient 502 on idempotent /v1/files/upload sanitizes Chinese filenames to ASCII, fails over to direct route, and succeeds
  let uploadTries = 0;
  const uploadRoutes = [];
  const uploadedFilenames = [];
  const retryFetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes("/v1/files/upload")) {
      uploadTries += 1;
      uploadRoutes.push(init?.outbound?.mode || "");
      const filePart = init?.body?.get?.("file");
      uploadedFilenames.push(filePart?.name || "");
      if (uploadTries === 1) {
        return { ok: false, status: 502, statusText: "Bad Gateway", headers: new Headers(), text: async () => JSON.stringify({ detail: "upstream upload gateway busy" }) };
      }
      return { ok: true, status: 200, headers: new Headers({ "content-type": "application/json" }), text: async () => JSON.stringify({ url: "https://cdn.seedance.nz/tmp/retried.png" }) };
    }
    return { ok: true, status: 200, headers: new Headers({ "content-type": "application/json" }), text: async () => JSON.stringify({ id: "nz_retry_ok", status: "queued" }) };
  };
  const retryRes = await adapters["openai-videos"].execute({
    provider: { id: "p-nz", protocol: "openai", baseUrl: "https://api.seedance.nz/v1", apiKey: "k-nz" },
    model: { id: "seedance-2.5-discount-multi", modelId: "seedance-2.5-discount-multi", modelProtocol: "openai-videos" },
    intent: "video.generate",
    input: {
      prompt: "重试上传测试",
      inputImages: [{ url: "/output/贴地旋转圣杯.jpg", blob: new Blob([Buffer.from("jpg")], { type: "image/jpeg" }), filename: "贴地旋转圣杯.jpg", local: true }],
    },
    params: { reference_mode: "first_last", auto_route_suffix: true, resolution: "720p", size: "16:9", duration: 4 },
    options: { onTaskSubmitted: () => {} },
    fetch: retryFetch,
  });
  assert.equal(uploadTries, 2);
  assert.deepEqual(uploadRoutes, ["auto", "direct"]);
  assert.deepEqual(uploadedFilenames, ["reference_image.jpg", "reference_image.jpg"]);
  assert.equal(retryRes.task_id, "nz_retry_ok");

  // 1c. Large PNG (>5MB) is proactively optimized to clean JPEG via sharp before upload,
  //     and a provider file-rejection error triggers aggressive baseline JPEG fallback on retry
  const sharpCalls = [];
  const fakeSharp = (buf) => {
    const ops = { bufLen: buf.length, resized: false, flattened: false, format: "" };
    const chain = {
      metadata: async () => ({ width: 2720, height: 1530, hasAlpha: false }),
      rotate: () => chain,
      flatten: () => { ops.flattened = true; return chain; },
      resize: () => { ops.resized = true; return chain; },
      toColorspace: () => chain,
      jpeg: (opts) => { ops.format = opts?.progressive === false && opts?.mozjpeg === false ? "baseline-jpeg" : "jpeg"; return chain; },
      webp: () => { ops.format = "webp"; return chain; },
      toBuffer: async () => {
        sharpCalls.push({ ...ops });
        return Buffer.from(ops.flattened ? "SMALL_BASELINE_JPG" : "OPTIMIZED_JPG_BYTES");
      },
    };
    return chain;
  };
  let optAttempts = 0;
  const optSizes = [];
  const optTypes = [];
  const optFetch = async (url, init = {}) => {
    if (String(url).includes("/v1/files/upload")) {
      optAttempts += 1;
      const part = init.body.get("file");
      optSizes.push(part?.size || 0);
      optTypes.push(part?.type || "");
      if (optAttempts === 1) {
        return {
          ok: false,
          status: 502,
          statusText: "Bad Gateway",
          headers: new Headers({ "content-type": "application/json" }),
          text: async () => JSON.stringify({ detail: "file upload provider rejected the file, please check the file and retry" }),
        };
      }
      return { ok: true, status: 200, headers: new Headers({ "content-type": "application/json" }), text: async () => JSON.stringify({ url: "https://cdn.seedance.nz/tmp/optimized.jpg" }) };
    }
    return { ok: true, status: 200, headers: new Headers({ "content-type": "application/json" }), text: async () => JSON.stringify({ id: "nz_opt_ok", status: "queued" }) };
  };
  const bigPngBuffer = Buffer.alloc(5_682_119, 0x41);
  const optRes = await adapters["openai-videos"].execute({
    provider: { id: "p-nz", protocol: "openai", baseUrl: "https://api.seedance.nz/v1", apiKey: "k-nz" },
    model: { id: "seedance-2.5-discount-multi", modelId: "seedance-2.5-discount-multi", modelProtocol: "openai-videos" },
    intent: "video.generate",
    input: {
      prompt: "大图优化与降级重试测试",
      inputImages: [{ url: "/output/store-big.png", blob: new Blob([bigPngBuffer], { type: "image/png" }), filename: "image_00132.png", local: true }],
    },
    params: { reference_mode: "first_last", auto_route_suffix: true, resolution: "720p", size: "16:9", duration: 4 },
    options: { onTaskSubmitted: () => {}, sharpImpl: fakeSharp },
    fetch: optFetch,
  });
  assert.equal(optRes.task_id, "nz_opt_ok");
  assert.equal(optAttempts, 2);
  assert.equal(sharpCalls.length, 2);
  assert.equal(sharpCalls[0].format, "jpeg");
  assert.equal(sharpCalls[1].format, "baseline-jpeg");
  assert.equal(sharpCalls[1].resized, true);
  assert.deepEqual(optTypes, ["image/jpeg", "image/jpeg"]);
  assert.ok(optSizes[0] < 100 && optSizes[1] < 100);

  // 2. t2v mode -> routes to seedance-2.5-discount-t2v with no images and no metadata.content
  await adapters["openai-videos"].execute({
    provider: { id: "p-nz", protocol: "openai", baseUrl: "https://api.seedance.nz/v1", apiKey: "k-nz" },
    model: { id: "seedance-2.5-discount-multi", modelId: "seedance-2.5-discount-multi", modelProtocol: "openai-videos" },
    intent: "video.generate",
    input: {
      prompt: "纯文生视频测试",
      inputImages: [{ url: "https://cdn.example.com/ignored.png", role: "first_frame" }],
    },
    params: { reference_mode: "t2v", auto_route_suffix: true, resolution: "720p", size: "16:9", duration: 6 },
    options: { onTaskSubmitted: () => {} },
    fetch: nzFetch,
  });
  assert.equal(nzBodies[1].model, "seedance-2.5-discount-t2v");
  assert.equal(nzBodies[1].images, undefined);
  assert.equal(nzBodies[1].metadata.content, undefined);
  assert.equal(nzBodies[1].metadata.ratio, "16:9");

  // 3. first_last on -multi with auto_route_suffix=false -> rejects clearly before submitting wrong mode
  await assert.rejects(
    () => adapters["openai-videos"].execute({
      provider: { id: "p-nz", protocol: "openai", baseUrl: "https://api.seedance.nz/v1", apiKey: "k-nz" },
      model: { id: "seedance-2.5-discount-multi", modelId: "seedance-2.5-discount-multi", modelProtocol: "openai-videos" },
      intent: "video.generate",
      input: {
        prompt: "镜头平滑过渡",
        inputImages: [
          { url: "https://cdn.example.com/start.png", role: "first_frame" },
          { url: "https://cdn.example.com/end.png", role: "last_frame" },
        ],
      },
      params: { reference_mode: "first_last", auto_route_suffix: false, resolution: "720p", size: "16:9", duration: 5 },
      options: { onTaskSubmitted: () => {} },
      fetch: nzFetch,
    }),
    /多模态参考模型（-multi）.*首尾帧/,
  );
});
