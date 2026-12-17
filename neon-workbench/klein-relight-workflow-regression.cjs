const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const {
  KLEIN_RELIGHT_PROFILES,
  KLEIN_RELIGHT_VERSION,
  FLORENCE_GROUNDING_TASK,
  FLORENCE_SEGMENTATION_TASK,
  addKleinRelightGate,
  extractFlorenceDetections,
  analyzeFlorenceDetections,
  supportsFlorenceTask,
  buildKleinRelightPreflightWorkflow,
  buildKleinRelightWorkflow,
  assertKleinRelightPreflight,
  validateKleinRelightCapabilities,
  validateKleinRelightTemplate,
} = require("./design-sources/klein-relight-workflow.cjs");
const vm = require("node:vm");
const { createRequire } = require("node:module");
function loadComfyWorkflowTaskService() {
  const filePath = path.resolve(__dirname, "./design-sources/comfy-workflow-task-service.js");
  const code = fs.readFileSync(filePath, "utf8");
  const mod = { exports: {} };
  const localRequire = createRequire(filePath);
  const fn = vm.runInThisContext(`(function(exports, require, module, __filename, __dirname) {\n${code}\n})`, { filename: filePath });
  fn(mod.exports, localRequire, mod, filePath, path.dirname(filePath));
  return mod.exports;
}
const { createComfyWorkflowTaskService } = loadComfyWorkflowTaskService();

const templatePath = process.env.KLEIN_RELIGHT_TEMPLATE
  || path.resolve(__dirname, "../host-sources/app/workflows/klein-adaptive-lighting-relight.json");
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

// Verify Qwen3-VL prompt keeps UNKNOWN and visually specific examples
assert.match(template["55"].inputs.text, /white quilted tablet sleeve with pink corners/);
assert.match(template["55"].inputs.text, /UNKNOWN/);

// Verify gate diagnostic output 90009, selective mask override, raw-mask check, and growth override
const gatedDefault = addKleinRelightGate(buildKleinRelightWorkflow(template, {
  profile: "medium", imageName: "in.png", outputPrefix: "p1", seed: 42,
}));
assert.deepEqual(gatedDefault["90009"], { class_type: "PreviewAny", inputs: { source: ["51", 3] } });
assert.deepEqual(gatedDefault["90006"].inputs.mask, ["72", 0]);
const gatedFiltered = addKleinRelightGate(buildKleinRelightWorkflow(template, {
  profile: "medium", imageName: "in.png", outputPrefix: "p2", seed: 42,
}), { outputMaskSelect: "1", growthPercent: 10, checkRawMaskOnly: true });
assert.equal(gatedFiltered["51"].inputs.output_mask_select, "1");
assert.equal(gatedFiltered["72"].inputs["生长百分比"], 10);
assert.deepEqual(gatedFiltered["90006"].inputs.mask, ["90005", 0]);

// Verify Python repr and JSON parsing + exact ComfyUI_00728_.png (2763x1256) oversized box filtering
const pythonReprHistory = {
  outputs: {
    "90009": {
      text: ["[{'bboxes': [[1.0, 0.0, 2427.0, 1254.0], [690.0, 410.0, 1790.0, 1020.0]], 'labels': ['tablet case', 'tablet case']}]"],
    },
  },
};
const parsedDetections = extractFlorenceDetections(pythonReprHistory, "90009");
assert.equal(parsedDetections.length, 2);
const analyzed = analyzeFlorenceDetections(parsedDetections, 2763, 1256);
assert.deepEqual(analyzed.oversizedIndices, [0]);
assert.deepEqual(analyzed.validIndices, [1]);
assert.equal(analyzed.recommendedGrowth, 25);

// Verify large legitimate close-up subject shrinks growth percent dynamically
const closeUpAnalyzed = analyzeFlorenceDetections([{ index: 0, bbox: [200, 100, 1800, 1100], label: "bottle" }], 2000, 1400);
assert.deepEqual(closeUpAnalyzed.oversizedIndices, []);
assert.deepEqual(closeUpAnalyzed.validIndices, [0]);
assert.equal(closeUpAnalyzed.recommendedGrowth, 10);

// End-to-end service tests: oversized bbox filter retry, segmentation fallback, and clear failure reasons
(async () => {
  const os = require("node:os");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bendo-relight-qa-"));
  const imgFile = path.join(tmpDir, "ComfyUI_00728_.png");
  // Minimal 1x1 PNG header bytes, with dimensions supplied via stubbed getImageDimensionsFromBuffer
  fs.writeFileSync(imgFile, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]));
  const baseInfo = objectInfoFor(template);
  baseInfo.Florence2Run.input.required.task = [[FLORENCE_GROUNDING_TASK, FLORENCE_SEGMENTATION_TASK], {}];
  for (const gateType of ["RegexMatch", "GoohaiRouteBlocker", "easy isMaskEmpty", "InvertMask", "PreviewImage"]) {
    baseInfo[gateType] = { input: { required: {}, optional: {}, hidden: {} } };
  }
  assert.equal(supportsFlorenceTask(baseInfo, FLORENCE_SEGMENTATION_TASK), true);

  async function runScenario(histories) {
    const tasks = new Map();
    const submittedWorkflows = [];
    let callIdx = 0;
    const service = createComfyWorkflowTaskService({
      mediaTaskService: { get: id => tasks.get(id), set: (id, v) => tasks.set(id, v) },
      registerMedia: async () => ({ id: "asset-relit-1" }),
      updateTask: (id, patch) => tasks.set(id, { ...(tasks.get(id) || {}), ...patch }),
      cleanupTasks: () => {},
      workflowFiles: {
        ttp: templatePath, seedvr2: templatePath, shoeSwap: templatePath,
        outpaint: templatePath, runninghubOutpaint: templatePath,
        flux2KleinEdit: templatePath, qwenEditAngle: templatePath,
        qwenImage21Redraw: templatePath, removeBackground: templatePath,
        kandinskySr: templatePath, kandinskyVideoSr: templatePath,
        kleinRelight: templatePath,
      },
      comfyClient: {
        normalizeUrl: () => "http://127.0.0.1:8188",
        fetchObjectInfo: async () => baseInfo,
        uploadFile: async () => ({ name: "uploaded_00728.png", subfolder: "" }),
        submitPrompt: async (_url, wf) => { submittedWorkflows.push(wf); return `prompt-${submittedWorkflows.length}`; },
        waitForHistory: async () => histories[callIdx++] || { outputs: {} },
        readHistoryImageDimensions: async () => ({ width: 1536, height: 1024 }),
        saveHistoryImages: async () => ["/output/relit_result.png"],
      },
      comfyBackgroundRemoval: {},
      getImageReferenceDimensions: () => ({ width: 2763, height: 1256 }),
      getImageDimensionsFromBuffer: () => ({ width: 2763, height: 1256 }),
      resolveOriginalImage: async () => ({ file: imgFile, assetId: "src-asset-1" }),
      maxMediaUploadBytes: 50 * 1024 * 1024,
      runRunningHubOutpaintTask: async () => {},
      readJson: async () => ({ image: "/output/src.png", profile: "medium" }),
      sendJson: () => {},
      formatErrorMessage: err => String(err?.message || err),
    });
    const req = { method: "POST", url: "/api/klein-relight", headers: {}, auth: { user: { id: "u1" } } };
    await service.handleUpscale(req, {}, "klein-relight");
    const taskId = [...tasks.keys()][0];
    for (let i = 0; i < 50; i++) {
      const current = tasks.get(taskId);
      if (current && ["success", "failed"].includes(current.status)) {
        return { task: current, submittedWorkflows };
      }
      await new Promise(r => setTimeout(r, 10));
    }
    throw new Error("task timed out");
  }

  try {
    // Scenario 1: 87.77% false box + 25% product box -> blocked by 90008 -> auto retry with output_mask_select="1" -> success!
    const s1 = await runScenario([
      {
        outputs: {
          "63": { text: ["tablet case"] },
          "74": { images: [{ filename: "mask74.png" }] },
          "90009": pythonReprHistory.outputs["90009"],
        },
      },
      {
        outputs: {
          "63": { text: ["tablet case"] },
          "74": { images: [{ filename: "mask74_r1.png" }] },
          "19": { images: [{ filename: "final_r1.png" }] },
          "90004": { images: [{ filename: "sample_r1.png" }] },
        },
      },
    ]);
    assert.equal(s1.task.status, "success", JSON.stringify(s1.task));
    assert.equal(s1.submittedWorkflows.length, 2);
    assert.equal(s1.submittedWorkflows[1]["51"].inputs.output_mask_select, "1");
    assert.deepEqual(s1.submittedWorkflows[1]["90006"].inputs.mask, ["90005", 0]);

    // Scenario 2: Empty mask (90005 blocked) -> auto fallback to referring_expression_segmentation -> success!
    const s2 = await runScenario([
      { outputs: { "63": { text: ["white quilted tablet sleeve"] } } },
      {
        outputs: {
          "63": { text: ["white quilted tablet sleeve"] },
          "74": { images: [{ filename: "mask74_seg.png" }] },
          "19": { images: [{ filename: "final_seg.png" }] },
          "90004": { images: [{ filename: "sample_seg.png" }] },
        },
      },
    ]);
    assert.equal(s2.task.status, "success", JSON.stringify(s2.task));
    assert.equal(s2.submittedWorkflows.length, 2);
    assert.equal(s2.submittedWorkflows[1]["51"].inputs.task, FLORENCE_SEGMENTATION_TASK);
    assert.equal(s2.submittedWorkflows[1]["72"].inputs["生长百分比"], 12);

    // Scenario 3: Both passes blocked by oversized mask (74 present, 19 missing) -> exact Chinese reason with target
    const s3 = await runScenario([
      { outputs: { "63": { text: ["tablet case"] }, "74": { images: [{ filename: "m1.png" }] } } },
      { outputs: { "63": { text: ["tablet case"] }, "74": { images: [{ filename: "m2.png" }] } } },
    ]);
    assert.equal(s3.task.status, "failed");
    assert.match(s3.task.error, /产品定位区域过大.*tablet case/);

    // Scenario 4: Both passes blocked by empty mask (74 missing) -> exact Chinese reason with target
    const s4 = await runScenario([
      { outputs: { "63": { text: ["silver watch"] } } },
      { outputs: { "63": { text: ["silver watch"] } } },
    ]);
    assert.equal(s4.task.status, "failed");
    assert.match(s4.task.error, /已识别产品（silver watch），但未定位到有效产品区域/);

    // Scenario 5: UNKNOWN -> immediate stop without wasted retries
    const s5 = await runScenario([{ outputs: { "63": { text: ["UNKNOWN"] } } }]);
    assert.equal(s5.task.status, "failed");
    assert.equal(s5.submittedWorkflows.length, 1);
    assert.match(s5.task.error, /未能识别画面中的主体产品/);

    console.log(JSON.stringify({ profiles: Object.keys(KLEIN_RELIGHT_PROFILES), template: path.basename(templatePath), cases: 14, scenarios: 5, ok: true }));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
})().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
