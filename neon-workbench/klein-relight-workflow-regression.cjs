const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const {
  KLEIN_RELIGHT_PROFILES,
  KLEIN_RELIGHT_VERSION,
  buildKleinRelightPreflightWorkflow,
  buildKleinRelightWorkflow,
  assertKleinRelightPreflight,
  validateKleinRelightCapabilities,
  validateKleinRelightTemplate,
} = require("./design-sources/klein-relight-workflow.cjs");

const templatePath = process.env.KLEIN_RELIGHT_TEMPLATE
  || "Q:/AI下载/Klein自适应光照溶图打光_.json";
const template = JSON.parse(fs.readFileSync(templatePath, "utf8"));

function objectInfoFor(workflow, options = {}) {
  const types = Object.fromEntries(Object.values(workflow).map(node => [node.class_type, {
    input: {
      required: Object.fromEntries(Object.keys(node.inputs).map(key => [key, [["option-a", "option-b"], {}]])),
      optional: {},
      hidden: {},
    },
  }]));
  Object.assign(types.UNETLoader.input.required, {
    unet_name: [["flux-2-klein-9b.safetensors"], {}],
  });
  Object.assign(types.VAEloader?.input?.required || {}, {});
  Object.assign(types.VAELoader.input.required, {
    vae_name: [["flux2-vae.safetensors"], {}],
  });
  Object.assign(types.CLIPLoader.input.required, {
    clip_name: [["qwen_3_8b.safetensors"], {}],
  });
  Object.assign(types.LoraLoaderModelOnly.input.required, {
    lora_name: [["Klein_4步自适应光照溶图打光_V1.safetensors"], {}],
  });
  Object.assign(types.DownloadAndLoadFlorence2Model.input.required, {
    model: [["microsoft/Florence-2-base"], {}],
  });
  Object.assign(types.Qwen3_VQA.input.required, {
    model: [["Qwen3-VL-4B-Instruct"], {}],
  });
  for (const id of Object.keys(options.missingNodes || {})) delete types[id];
  for (const [type, key, values] of options.missingModels || []) {
    types[type].input.required[key][0] = values;
  }
  return types;
}

assert.equal(validateKleinRelightTemplate(template).ok, true);
assert.equal(KLEIN_RELIGHT_VERSION, "klein-adaptive-lighting-relight-v1");
assert.deepEqual(
  Object.fromEntries(Object.entries(KLEIN_RELIGHT_PROFILES).map(([key, profile]) => [key, [profile.promptNode, profile.strengthModel, profile.steps]])),
  { light: ["50", 0.7, 4], medium: ["77", 1, 4], heavy: ["76", 1.2, 5] },
);

for (const profile of Object.values(KLEIN_RELIGHT_PROFILES)) {
  const original = structuredClone(template);
  const workflow = buildKleinRelightWorkflow(template, {
    profile: profile.id,
    imageName: "qa-original.png",
    outputPrefix: `klein_relight_${profile.id}_qa`,
    seed: 123456789,
  });
  assert.notEqual(workflow, template, "每次任务必须深拷贝模板");
  assert.deepEqual(template, original, "构建任务不能改共享模板");
  assert.equal(workflow["18"].inputs.image, "qa-original.png");
  assert.deepEqual(workflow["12"].inputs.prompt, [profile.promptNode, 0]);
  assert.equal(workflow["16"].inputs.strength_model, profile.strengthModel);
  assert.equal(workflow["6"].inputs.steps, profile.steps);
  assert.equal(workflow["6"].inputs.seed, 123456789);
  assert.equal(workflow["6"].inputs.cfg, 1);
  assert.equal(workflow["6"].inputs.sampler_name, "euler");
  assert.equal(workflow["6"].inputs.scheduler, "simple");
  assert.equal(workflow["6"].inputs.denoise, 1);
  assert.equal(workflow["64"].inputs["输出尺寸"], "原像素");
  assert.deepEqual(workflow["66"].inputs["最大尺寸"], ["65", 0]);
  assert.deepEqual(workflow["68"].inputs["裁剪图像"], ["2", 0]);
  assert.deepEqual(workflow["19"].inputs.images, ["68", 0]);
  assert.equal(workflow["19"].inputs.filename_prefix, `klein_relight_${profile.id}_qa`);
  assert.equal(workflow["10"], undefined, "Image Comparer 不应成为执行依赖");
  assert.equal(validateKleinRelightTemplate(workflow).ok, true);
}

const capabilities = validateKleinRelightCapabilities(template, objectInfoFor(template));
assert.deepEqual(capabilities.missingNodes, []);
assert.deepEqual(capabilities.missingModels, []);
assert.ok(Object.values(capabilities.availableWorkflow).some(node => node.class_type === "Qwen3_VQA"));
assert.ok(Object.values(capabilities.availableWorkflow).some(node => node.class_type === "GH_CropRestore"));

const missing = validateKleinRelightCapabilities(template, objectInfoFor(template, {
  missingNodes: { Florence2Run: true },
  missingModels: [["UNETLoader", "unet_name", ["other.safetensors"]]],
}));
assert.ok(missing.missingNodes.includes("Florence2Run"));
assert.ok(missing.missingModels.includes("flux-2-klein-9b.safetensors"));

const preflight = buildKleinRelightPreflightWorkflow(template, "qa-original.png");
assert.deepEqual(preflight["90001"].inputs.source, ["62", 0]);
assert.deepEqual(preflight["90002"].inputs.mask, ["72", 0]);
assert.deepEqual(preflight["90003"].inputs.images, ["90002", 0]);
assert.deepEqual(preflight["90004"].inputs.images, ["66", 0]);
assert.equal(preflight["18"].inputs.image, "qa-original.png");
assert.equal(preflight["19"], undefined);
assert.equal(template["10"]["class_type"], "Image Comparer (rgthree)");
assert.deepEqual(template["62"].inputs.list, ["55", 0], "Qwen 列表仍须经过 ListStringIndex");

assert.throws(
  () => assertKleinRelightPreflight({
    outputs: { "90001": { text: ["UNKNOWN"] } },
  }, { pixels: 4, maskPixels: 0, sampleWidth: 512, sampleHeight: 512 }, 1024, 1024),
  /UNKNOWN/,
);
assert.throws(
  () => assertKleinRelightPreflight({
    outputs: { "90001": { text: ["red handbag"] } },
  }, { pixels: 4, maskPixels: 0, sampleWidth: 512, sampleHeight: 512 }, 1024, 1024),
  /没有产生有效遮罩/,
);
assert.throws(
  () => assertKleinRelightPreflight({
    outputs: { "90001": { text: ["red handbag"] } },
  }, { pixels: 10, maskPixels: 10, sampleWidth: 512, sampleHeight: 512 }, 1024, 1024),
  /覆盖几乎整张图片/,
);
assert.deepEqual(
  assertKleinRelightPreflight({
    outputs: { "90001": { text: [" red handbag "] } },
  }, { pixels: 6, maskPixels: 2, sampleWidth: 768, sampleHeight: 768 }, 768, 768),
  { target: "red handbag", maskPixels: 2, pixels: 6 },
);

console.log(JSON.stringify({ profiles: Object.keys(KLEIN_RELIGHT_PROFILES), template: path.basename(templatePath), cases: 6 }));
