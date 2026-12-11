"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createRequire } = require("node:module");
const moduleCache = new Map();

function load(relative) {
  const filename = path.join(__dirname, "..", relative);
  if (moduleCache.has(filename)) return moduleCache.get(filename).exports;
  const module = { exports: {} };
  moduleCache.set(filename, module);
  const nativeRequire = createRequire(filename);
  const localRequire = name => {
    if (!name.startsWith(".")) return nativeRequire(name);
    let dependency = path.resolve(path.dirname(filename), name);
    if (!path.extname(dependency)) dependency += ".js";
    if (!fs.existsSync(dependency)) dependency = path.join(__dirname, "../host-sources/app", path.basename(dependency));
    return load(path.relative(path.join(__dirname, ".."), dependency));
  };
  vm.compileFunction(fs.readFileSync(filename, "utf8"), ["require", "module", "exports"], { filename })(
    localRequire, module, module.exports,
  );
  return module.exports;
}

const { catalogImagePresentation, makeCustomModelClientId } = load("host-sources/app/provider-catalog-service.js");
const { createImageModelCatalog } = load("host-sources/app/image-model-catalog.js");
const imageResolutionRules = load("host-sources/app/image-resolution-rules.js");
const { createProtocolRegistry } = load("neon-workbench/design-sources/provider-protocol-registry.js");
const { createMediaProtocolAdapters } = load("neon-workbench/design-sources/media-protocol-adapters.js");
const { createProtocolEngine } = load("neon-workbench/design-sources/provider-protocol-engine.js");
const { createProtocolCenter, validateCustomProtocol } = load("host-sources/app/protocol-center.js");
const { inferModelConfiguration } = load("neon-workbench/design-sources/provider-model-rules.js");

const imageCatalog = createImageModelCatalog({
  imageResolutionRules,
  imageModelRouting: { buildCandidateRecords: () => [] },
  readSettings: () => ({ providers: [] }),
  buildSettingsResponse: () => ({}),
  readTelemetryHistory: () => [],
  makeCustomModelClientId,
  midjourneyImageModelAlias: "midjourney",
  systemModelLabels: {},
});
const model = {
  id: "gemini-nano-banana-3",
  modelId: "gemini-nano-banana-3",
  providerProtocol: "openai",
  providerHost: "api.apimart.ai",
  modelProtocol: "gemini",
  platform: "",
  family: "",
  resolutions: ["1", "2"],
};
for (const modelId of ["gemini-nano-banana-3", "new-image-model-opaque-17"]) {
  const inferred = inferModelConfiguration({ id: modelId, capabilities: ["image.generate"] },
    { protocol: "openai", baseUrl: "https://api.apimart.ai" });
  assert.equal(inferred.protocol, "apimart", "new APIMART image models should infer the configured image-task executor without ID rules");
}
assert.equal(inferModelConfiguration({ id: "new-image-model-opaque-17", capabilities: ["image.generate"] },
  { protocol: "openai", baseUrl: "https://images.example" }).protocol, "openai");
const presentation = catalogImagePresentation(model, imageCatalog);
const banana = catalogImagePresentation({ ...model, resolutions: [] }, imageCatalog).imageParameters;
assert.equal(banana?.mode, "ratio-resolution");
assert.deepEqual(banana.resolutions, ["1", "2", "4", "8"]);
assert.ok(banana.ratios.includes("1:8"));
assert.equal(imageResolutionRules.normalizeImageParameters(banana, "1152x2048", "").resolution, "2");
assert.equal(imageResolutionRules.normalizeImageParameters(banana, "2K 9:16", "1").resolution, "");
assert.equal(imageResolutionRules.normalizeImageParameters(banana, "2K 9:16", "2K").size, "9:16");
assert.equal(imageResolutionRules.normalizeImageParameters(banana, "1:8", "8K").resolution, "8");
assert.equal(presentation.platform, "openai", "APIMART image transport must be reported separately from Google model family");
assert.equal(presentation.family, "gemini-3.1-flash-image");
assert.ok(imageCatalog.validateImageOutputRequest(model.id, "9:16", "2", { ...model, ...presentation }).supported);
assert.ok(imageCatalog.validateImageOutputRequest(model.id, "1152x2048", "2", { ...model, ...presentation }).supported,
  "APIMART preflight must accept the canvas pixel preset because its adapter maps that value to an aspect ratio");
assert.equal(imageCatalog.validateImageOutputRequest(model.id, "1152x2048", "", { ...model, ...presentation }).level, "2");
assert.equal(imageCatalog.validateImageOutputRequest(model.id, "1152x2048", "1K", { ...model, ...presentation }).supported, false);
assert.equal(imageCatalog.validateImageOutputRequest(model.id, "1600x1200", "2K", { ...model, ...presentation }).supported, false);
const openAiModel = { id: "gpt-image-2", modelId: "gpt-image-2", providerProtocol: "openai", providerHost: "api.openai.com",
  modelProtocol: "openai-images", platform: "openai", family: "gpt-image-2", resolutions: ["1", "2", "4"] };
const openAiPresentation = catalogImagePresentation(openAiModel, imageCatalog);
assert.ok(imageCatalog.validateImageOutputRequest(openAiModel.id, "9:16", "2", { ...openAiModel, ...openAiPresentation }).supported);
const nativeGeminiModel = { id: "gemini-3.1-flash-image", modelId: "gemini-3.1-flash-image",
  providerProtocol: "gemini", providerHost: "generativelanguage.googleapis.com", modelProtocol: "gemini",
  platform: "google", family: "gemini-3.1-flash-image", resolutions: ["1", "2", "4"] };
const nativeGeminiPresentation = catalogImagePresentation(nativeGeminiModel, imageCatalog);
assert.ok(imageCatalog.validateImageOutputRequest(nativeGeminiModel.id, "9:16", "2", { ...nativeGeminiModel, ...nativeGeminiPresentation }).supported);
assert.ok(!imageCatalog.validateImageOutputRequest(nativeGeminiModel.id, "1152x2048", "2", { ...nativeGeminiModel, ...nativeGeminiPresentation }).supported);

const persistedProtocols = [];
const adapters = createMediaProtocolAdapters({ wait: async () => {}, maxPolls: 2 });
const registry = createProtocolRegistry({ adapters, getCustomProtocols: () => persistedProtocols });
const customProfile = validateCustomProtocol({
  id: "qa-apimart-image-v1", label: "QA APIMART 图片协议", summary: "协议映射回归",
  scope: "model", runtimeProtocol: "apimart", capabilities: ["image.generate", "image.edit"],
  execution: {
    version: 1,
    operations: {
      "image.generate": {
        method: "POST", path: "/v1/images/generations",
        request: [
          { from: "model.id", to: "model", type: "string" },
          { from: "input.prompt", to: "prompt", type: "string" },
          { from: "params.size", to: "aspect_ratio", type: "string" },
          { from: "params.resolution", to: "resolution", type: "string", enum: { "2k": "2K", "2": "2K" } },
          { from: "input.images", to: "image_urls", type: "string-array" },
          { from: "params.n", to: "n", type: "integer", default: 1 },
        ],
        response: {
          taskId: "$.data[0].task_id",
          poll: { method: "GET", path: "/v2/jobs/{taskId}" },
          status: "$.data.status",
          completed: ["finished"],
          failed: ["error"],
          result: "$.data.result.images[*].url",
        },
      },
      "image.edit": {
        method: "POST", path: "/v1/images/edits",
        request: [
          { from: "model.id", to: "model", type: "string" },
          { from: "input.prompt", to: "prompt", type: "string" },
          { from: "params.size", to: "aspect_ratio", type: "string" },
          { from: "params.resolution", to: "resolution", type: "string", enum: { "2k": "2K", "2": "2K" } },
          { from: "input.images", to: "image_urls", type: "string-array" },
          { from: "params.n", to: "n", type: "integer", default: 1 },
        ],
        response: {
          taskId: "$.data[0].task_id", poll: { method: "GET", path: "/v2/jobs/{taskId}" },
          status: "$.data.status", completed: ["finished"], failed: ["error"],
          result: "$.data.result.images[*].url",
        },
      },
    },
  },
}, registry);
assert.equal(customProfile.execution.operations["image.generate"].request[2].to, "aspect_ratio");
assert.throws(() => validateCustomProtocol({ ...customProfile, execution: {
  version: 1, operations: { "image.generate": { request: [{ from: "process.env.KEY", to: "__proto__.x" }] } },
} }, registry), /映射|来源|目标|路径|source|target/i);
persistedProtocols.push(customProfile);

async function main() {
const adapterCalls = [];
let polls = 0;
const fetch = async (url, request = {}) => {
  adapterCalls.push({ url: String(url), method: request.method || "GET", body: request.body ? JSON.parse(request.body) : null });
  if (String(url).endsWith("/v1/images/edits") || String(url).endsWith("/v1/images/generations")) {
    return new Response(JSON.stringify({ data: [{ task_id: "job-123" }] }), { status: 200, headers: { "content-type": "application/json" } });
  }
  if (String(url).includes("/v1/tasks/")) {
    polls += 1;
    return new Response(JSON.stringify({ data: { status: "completed", images: [{ url: "https://images.example/result.png" }] } }),
      { status: 200, headers: { "content-type": "application/json" } });
  }
  if (String(url).includes("/v2/jobs/")) {
    polls += 1;
    return new Response(JSON.stringify({ data: { status: "finished", result: { images: [{ url: ["https://images.example/result.png"] }] } } }),
      { status: 200, headers: { "content-type": "application/json" } });
  }
  polls += 1;
  return new Response(JSON.stringify({ job: { state: "finished", output: { images: [{ url: "https://images.example/result.png" }] } } }),
    { status: 200, headers: { "content-type": "application/json" } });
};
const provider = { id: "apimart", protocol: "openai", baseUrl: "https://api.apimart.ai", apiKey: "never-print-this" };
const customModel = { id: "test-opaque-model-927", modelProtocol: customProfile.id, protocol: customProfile.id,
  metadata: { upstreamModel: "test-opaque-model-927" } };
const generated = await adapters.apimart.execute({ provider, model: customModel, intent: "image.generate",
  input: { prompt: "orchard", inputImages: ["https://assets.example/ref1.png", "https://assets.example/ref2.png"] },
  params: { size: "9:16", resolution: "2", n: 1 }, options: {}, fetch });
assert.equal(generated.data[0].url, "https://images.example/result.png");
assert.equal(polls, 1, "async state and result paths must come from the saved protocol mapping");
assert.equal(adapterCalls[0].url, "https://api.apimart.ai/v1/images/generations");
assert.deepEqual(adapterCalls[0].body, {
  model: "test-opaque-model-927", prompt: "orchard", size: "9:16",
  resolution: "2K", image_urls: ["https://assets.example/ref1.png", "https://assets.example/ref2.png"], n: 1,
});
assert.equal(adapterCalls[1].url, "https://api.apimart.ai/v1/tasks/job-123");
assert.ok(!JSON.stringify(adapterCalls).includes(provider.apiKey), "requests must not expose saved credentials");

adapterCalls.length = 0;
polls = 0;
const engine = createProtocolEngine({ registry, outboundFetch: fetch });
const legacyGemini = { id: "gemini-nano-banana-3", modelProtocol: "gemini" };
const legacyRoute = engine.describeExecution(provider, legacyGemini, "image.generate");
assert.equal(legacyRoute.runtimeProtocol, "apimart", "legacy Gemini image profiles on APIMART must resolve to the APIMART executor");
const legacyResult = await engine.execute(provider, legacyGemini, "image.generate",
  { prompt: "orchard", inputImages: ["https://assets.example/ref1.png", "https://assets.example/ref2.png"] },
  { size: "1152x2048", resolution: "2K", aspect_ratio: "9:16", image_size: "2K", n: 1 });
assert.equal(legacyResult.data[0].url, "https://images.example/result.png");
assert.deepEqual(adapterCalls[0].body, {
  model: "gemini-nano-banana-3", prompt: "orchard", size: "9:16", resolution: "2K",
  image_urls: ["https://assets.example/ref1.png", "https://assets.example/ref2.png"], n: 1,
});
adapterCalls.length = 0;
const orderedReferences = [3, 1, 2].map(index => `https://assets.example/ref${index}.png`);
await engine.execute(provider, legacyGemini, "image.edit", { prompt: "按图1、图2、图3顺序排列", inputImages: orderedReferences },
  { size: "1:8", resolution: "8K", n: 1 });
assert.equal(adapterCalls[0].url, "https://api.apimart.ai/v1/images/generations");
assert.deepEqual(adapterCalls[0].body, {
  model: "gemini-nano-banana-3", prompt: "按图1、图2、图3顺序排列", size: "1:8", resolution: "8K",
  image_urls: orderedReferences, n: 1,
});
adapterCalls.length = 0;
polls = 0;
let submittedTask;
const routed = await engine.execute(provider, customModel, "image.generate",
  { prompt: "orchard", inputImages: ["https://assets.example/ref1.png", "https://assets.example/ref2.png"] },
  { size: "9:16", resolution: "2k", n: 1 }, { onTaskSubmitted: task => { submittedTask = task; } });
assert.match(submittedTask.protocol, /^apimart:[a-f0-9]{20}$/);
assert.equal(routed.data[0].url, "https://images.example/result.png");
assert.equal(adapterCalls[1].url, "https://api.apimart.ai/v2/jobs/job-123");
assert.deepEqual(adapterCalls[0].body, {
  model: "test-opaque-model-927", prompt: "orchard", aspect_ratio: "9:16",
  resolution: "2K", image_urls: ["https://assets.example/ref1.png", "https://assets.example/ref2.png"], n: 1,
});
const protocols = persistedProtocols;
const store = { listPublic: () => [{ id: "apimart", name: "APIMART", protocol: "openai", models: [
  { id: customModel.id, modelProtocol: customProfile.id },
] }] };
const center = createProtocolCenter({ db: { getSetting: () => protocols,
  setSetting: (_key, value) => protocols.splice(0, protocols.length, ...value) },
  store, registry, resolver: { listCandidates: () => [{ provider, model: customModel }], getAutoFallback: () => false }, engine });
center.save(customProfile);
const reloaded = center.list().modelProtocols.find(item => item.id === customProfile.id);
assert.equal(reloaded.execution.operations["image.generate"].path, "/v1/images/generations");
const route = center.routeTest({ intent: "image.generate", providerId: "apimart", modelId: customModel.id });
assert.equal(route.selected.operation.path, "/v1/images/generations");
assert.equal(route.selected.runnable, true);
console.log("APIMART 公共模型能力推导、声明式模型协议保存、路由映射、请求体映射及异步响应解析通过。");
}
main().catch(error => { console.error(error); process.exitCode = 1; });
