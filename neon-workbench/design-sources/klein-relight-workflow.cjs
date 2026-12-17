"use strict";

const KLEIN_RELIGHT_VERSION = "klein-adaptive-lighting-relight-v1";
const KLEIN_RELIGHT_NODES = Object.freeze({
  input: "18",
  qwen: "55",
  qwenList: "62",
  florence: "51",
  mask: "72",
  edit: "12",
  sampler: "6",
  lora: "16",
  save: "19",
  output: "68",
  diagnosticPrefix: "900",
});
const KLEIN_RELIGHT_MODELS = Object.freeze({
  unet: "flux-2-klein-9b.safetensors",
  clip: "qwen_3_8b.safetensors",
  vae: "flux2-vae.safetensors",
  lora: "Klein_4步自适应光照溶图打光_V1.safetensors",
  vision: "Qwen3-VL-4B-Instruct",
  florence: "microsoft/Florence-2-base",
});

const KLEIN_RELIGHT_PROFILES = Object.freeze({
  light: Object.freeze({ id: "light", label: "轻度", promptNode: "50", strengthModel: 0.7, steps: 4 }),
  medium: Object.freeze({ id: "medium", label: "中度", promptNode: "77", strengthModel: 1, steps: 4 }),
  heavy: Object.freeze({ id: "heavy", label: "重度", promptNode: "76", strengthModel: 1.2, steps: 5 }),
});

const REQUIRED_NODE_TYPES = Object.freeze({
  "2": "VAEDecode",
  "3": "UNETLoader",
  "4": "VAELoader",
  "5": "CLIPLoader",
  "6": "KSampler",
  "12": "PainterFluxImageEdit",
  "16": "LoraLoaderModelOnly",
  "18": "ImageLoader",
  "19": "SaveImage",
  "50": "PrimitiveStringMultiline",
  "51": "Florence2Run",
  "54": "DownloadAndLoadFlorence2Model",
  "55": "Qwen3_VQA",
  "62": "ListStringIndex",
  "64": "GH_MaskCropV2",
  "65": "GoohaiUniversalSlider",
  "66": "图像缩放范围孤海",
  "68": "GH_CropRestore",
  "72": "GH_MaskGrowthBlur",
  "75": "GetImageSize",
  "76": "PrimitiveStringMultiline",
  "77": "PrimitiveStringMultiline",
});

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function connectionEquals(value, nodeId, outputIndex) {
  return Array.isArray(value) && value.length === 2 && String(value[0]) === String(nodeId)
    && Number(value[1]) === Number(outputIndex);
}

function validateKleinRelightTemplate(workflow) {
  const errors = [];
  if (!workflow || typeof workflow !== "object" || Array.isArray(workflow)) {
    return { ok: false, errors: ["API Prompt 工作流必须是对象。"] };
  }
  for (const [id, type] of Object.entries(REQUIRED_NODE_TYPES)) {
    if (workflow[id]?.class_type !== type || !workflow[id]?.inputs) errors.push(`节点 ${id} 缺失或类型不符（${type}）。`);
  }
  const exactConnections = [
    ["12", "width", "75", 0], ["12", "height", "75", 1],
    ["12", "image1", "66", 0], ["51", "text_input", "62", 0], ["51", "image", "18", 0],
    ["55", "image", "18", 0], ["62", "list", "55", 0], ["64", "图像", "18", 0],
    ["64", "遮罩", "72", 0], ["66", "图像", "64", 1], ["68", "接缝", "64", 0],
    ["68", "裁剪图像", "2", 0], ["72", "遮罩", "51", 1], ["75", "image", "66", 0],
    ["19", "images", "68", 0],
  ];
  for (const [node, key, upstream, index] of exactConnections) {
    if (!connectionEquals(workflow[node]?.inputs?.[key], upstream, index)) {
      errors.push(`节点 ${node} 输入 ${key} 未按模板连接到 ${upstream}:${index}。`);
    }
  }
  const selectedPrompt = workflow["12"]?.inputs?.prompt;
  const profile = Object.values(KLEIN_RELIGHT_PROFILES).find(item =>
    connectionEquals(selectedPrompt, item.promptNode, 0)
    && workflow["16"]?.inputs?.strength_model === item.strengthModel
    && workflow["6"]?.inputs?.steps === item.steps);
  const preservedTemplateDefault = connectionEquals(selectedPrompt, "77", 0)
    && workflow["16"]?.inputs?.strength_model === 0.7
    && workflow["6"]?.inputs?.steps === 4;
  if (!profile && !preservedTemplateDefault) errors.push("溶图 Prompt、LoRA 强度及采样步数必须匹配同一档位。");
  const requiredValues = [
    ["3", "unet_name", KLEIN_RELIGHT_MODELS.unet],
    ["4", "vae_name", KLEIN_RELIGHT_MODELS.vae],
    ["5", "clip_name", KLEIN_RELIGHT_MODELS.clip],
    ["5", "type", "flux2"],
    ["16", "lora_name", KLEIN_RELIGHT_MODELS.lora],
    ["54", "model", KLEIN_RELIGHT_MODELS.florence],
    ["55", "model", KLEIN_RELIGHT_MODELS.vision],
    ["55", "quantization", "none"],
    ["55", "keep_model_loaded", false],
    ["51", "task", "caption_to_phrase_grounding"],
    ["62", "index", 0],
    ["64", "输出尺寸", "原像素"],
    ["65", "值", 2048],
    ["66", "限制模式", "长边"],
    ["66", "最小尺寸", 768],
    ["66", "整除数", 32],
    ["68", "遮罩扩展百分比", 4],
    ["68", "遮罩羽化百分比", 5],
    ["68", "颜色还原强度", 1],
    ["72", "生长百分比", 25],
    ["72", "模糊百分比", 0],
    ["72", "填充孔洞", false],
    ["72", "圆角模式", false],
    ["6", "cfg", 1],
    ["6", "sampler_name", "euler"],
    ["6", "scheduler", "simple"],
    ["6", "denoise", 1],
    ["12", "mode", "1_image"],
    ["12", "batch_size", 1],
  ];
  for (const [node, key, expected] of requiredValues) {
    if (workflow[node]?.inputs?.[key] !== expected) errors.push(`节点 ${node}.${key} 不符合已验证模板值。`);
  }
  for (const id of ["50", "76", "77"]) {
    if (typeof workflow[id]?.inputs?.value !== "string" || !workflow[id].inputs.value.trim()) {
      errors.push(`节点 ${id} 缺少原始档位提示词。`);
    }
  }
  if (!workflow["55"]?.inputs?.text?.includes("UNKNOWN")) errors.push("Qwen 视觉识别没有保留 UNKNOWN 失败标记。");
  return { ok: errors.length === 0, errors };
}

function listNodeInputSchema(info, name) {
  return info?.input?.required?.[name] || info?.input?.optional?.[name] || info?.input?.hidden?.[name] || null;
}

const GATE_NODES = ["RegexMatch", "GoohaiRouteBlocker", "easy isMaskEmpty", "InvertMask", "PreviewImage"];
const FLORENCE_GROUNDING_TASK = "caption_to_phrase_grounding";
const FLORENCE_SEGMENTATION_TASK = "referring_expression_segmentation";
const OVERSIZED_BOX_AREA_RATIO = 0.72;
const MIN_BOX_AREA_RATIO = 0.0015;

function addKleinRelightGate(workflow, options = {}) {
  const blocker = (value, condition) => ({ class_type: "GoohaiRouteBlocker",
    inputs: { any: value, "是否阻断": condition, "阻断模式": "中断后续分支" } });
  const florenceTask = options.florenceTask === FLORENCE_SEGMENTATION_TASK
    ? FLORENCE_SEGMENTATION_TASK
    : FLORENCE_GROUNDING_TASK;
  workflow["51"].inputs.task = florenceTask;
  if (typeof options.outputMaskSelect === "string") {
    workflow["51"].inputs.output_mask_select = options.outputMaskSelect;
  }
  const growth = Number(options.growthPercent);
  if (Number.isFinite(growth) && growth >= 0 && growth <= 100 && workflow["72"]?.inputs) {
    workflow["72"].inputs["生长百分比"] = Math.round(growth);
  }
  workflow["90001"] = { class_type: "RegexMatch", inputs: {
    string: ["62", 0], regex_pattern: "^\\s*$|\\bUNKNOWN\\b", case_insensitive: true, multiline: false, dotall: false,
  } };
  workflow["90002"] = blocker(["62", 0], ["90001", 0]);
  workflow["51"].inputs.text_input = ["90002", 0];
  workflow["90003"] = { class_type: "easy isMaskEmpty", inputs: { mask: ["51", 1] } };
  workflow["90005"] = blocker(["51", 1], ["90003", 0]);
  workflow["72"].inputs["遮罩"] = ["90005", 0];
  const fullMaskCheckSource = options.checkRawMaskOnly ? ["90005", 0] : ["72", 0];
  workflow["90006"] = { class_type: "InvertMask", inputs: { mask: fullMaskCheckSource } };
  workflow["90007"] = { class_type: "easy isMaskEmpty", inputs: { mask: ["90006", 0] } };
  workflow["90008"] = blocker(["72", 0], ["90007", 0]);
  workflow["64"].inputs["遮罩"] = ["90008", 0];
  workflow["90004"] = { class_type: "PreviewImage", inputs: { images: ["66", 0] } };
  workflow["90009"] = { class_type: "PreviewAny", inputs: { source: ["51", 3] } };
  return workflow;
}

function supportsFlorenceTask(objectInfo, taskName) {
  const choices = schemaChoices(listNodeInputSchema(objectInfo?.Florence2Run, "task"));
  return choices.includes(taskName);
}

function parseFlorenceDataPayload(raw) {
  if (!raw) return null;
  if (typeof raw === "object") return raw;
  const text = String(raw).trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {}
  // PreviewAny in ComfyUI often emits Python repr with single quotes and True/False/None.
  try {
    const normalized = text
      .replace(/\bNone\b/g, "null")
      .replace(/\bTrue\b/g, "true")
      .replace(/\bFalse\b/g, "false")
      .replace(/'([^'\\]*(?:\\.[^'\\]*)*)'/g, (_, inner) => JSON.stringify(inner.replace(/\\'/g, "'")));
    return JSON.parse(normalized);
  } catch {}
  const bboxesMatch = /["']?bboxes["']?\s*:\s*(\[\[[\s\S]*?\]\])/.exec(text);
  if (bboxesMatch) {
    try {
      return { bboxes: JSON.parse(bboxesMatch[1]), labels: [] };
    } catch {}
  }
  return null;
}

function extractFlorenceDetections(history, previewNodeId = "90009") {
  const output = history?.outputs?.[previewNodeId];
  if (!output) return [];
  const candidates = [];
  const visit = value => {
    if (value == null) return;
    if (typeof value === "string") {
      const parsed = parseFlorenceDataPayload(value);
      if (parsed) candidates.push(parsed);
      return;
    }
    if (Array.isArray(value)) {
      if (value.some(item => item && typeof item === "object" && Array.isArray(item.bboxes))) {
        candidates.push(...value);
      } else {
        value.forEach(visit);
      }
      return;
    }
    if (typeof value === "object") {
      if (Array.isArray(value.bboxes)) {
        candidates.push(value);
        return;
      }
      for (const key of ["text", "string", "strings", "ui"]) {
        if (value[key] !== undefined) visit(value[key]);
      }
    }
  };
  visit(output);
  const detections = [];
  for (const item of candidates) {
    const entries = Array.isArray(item) ? item : [item];
    for (const entry of entries) {
      if (!entry || typeof entry !== "object" || !Array.isArray(entry.bboxes)) continue;
      const labels = Array.isArray(entry.labels) ? entry.labels : [];
      entry.bboxes.forEach((box, index) => {
        if (!Array.isArray(box) || box.length < 4) return;
        const coords = box.slice(0, 4).map(Number);
        if (coords.some(n => !Number.isFinite(n))) return;
        detections.push({
          index,
          bbox: coords,
          label: String(labels[index] || ""),
        });
      });
      if (detections.length) return detections;
    }
  }
  return detections;
}

function analyzeFlorenceDetections(detections, sourceWidth, sourceHeight) {
  const width = Number(sourceWidth || 0);
  const height = Number(sourceHeight || 0);
  const totalArea = width * height;
  if (!Array.isArray(detections) || !detections.length || !Number.isFinite(totalArea) || totalArea <= 0) {
    return { total: 0, validIndices: [], oversizedIndices: [], maxValidAreaRatio: 0, recommendedGrowth: 25 };
  }
  const valid = [];
  const oversized = [];
  for (const item of detections) {
    const [rawX1, rawY1, rawX2, rawY2] = item.bbox;
    const x1 = Math.max(0, Math.min(width, Math.min(rawX1, rawX2)));
    const y1 = Math.max(0, Math.min(height, Math.min(rawY1, rawY2)));
    const x2 = Math.max(0, Math.min(width, Math.max(rawX1, rawX2)));
    const y2 = Math.max(0, Math.min(height, Math.max(rawY1, rawY2)));
    const boxW = Math.max(0, x2 - x1);
    const boxH = Math.max(0, y2 - y1);
    const widthRatio = boxW / width;
    const heightRatio = boxH / height;
    const areaRatio = (boxW * boxH) / totalArea;
    const enriched = { ...item, widthRatio, heightRatio, areaRatio };
    if (areaRatio >= OVERSIZED_BOX_AREA_RATIO || (widthRatio >= 0.92 && heightRatio >= 0.85)) {
      oversized.push(enriched);
    } else if (areaRatio >= MIN_BOX_AREA_RATIO) {
      valid.push(enriched);
    }
  }
  const maxValidAreaRatio = valid.reduce((max, item) => Math.max(max, item.areaRatio), 0);
  const recommendedGrowth = maxValidAreaRatio >= 0.5 ? 10 : maxValidAreaRatio >= 0.35 ? 15 : 25;
  return {
    total: detections.length,
    validIndices: valid.map(item => item.index),
    oversizedIndices: oversized.map(item => item.index),
    maxValidAreaRatio,
    recommendedGrowth,
  };
}

function schemaChoices(schema) {
  if (!Array.isArray(schema)) return [];
  if (Array.isArray(schema[0])) return schema[0].map(String);
  if (schema[1]?.options && Array.isArray(schema[1].options)) return schema[1].options.map(String);
  return [];
}

function normalizeModelName(value) {
  return String(value || "").replaceAll("\\", "/");
}

function validateKleinRelightCapabilities(workflow, objectInfo) {
  const missingNodes = [];
  const missingInputs = [];
  const missingModels = [];
  const availableWorkflow = {};
  for (const [id, node] of Object.entries(workflow || {})) {
    if (id === "10") continue;
    const info = objectInfo?.[node?.class_type];
    if (!info) {
      missingNodes.push(String(node?.class_type || `节点 ${id}`));
      continue;
    }
    availableWorkflow[id] = node;
    for (const name of Object.keys(node.inputs || {})) {
      if (id === "65" && ["ghs_dom", "output_type"].includes(name)) continue;
      if (!listNodeInputSchema(info, name)) missingInputs.push(`${node.class_type}.${name}`);
    }
  }
  const checkModel = (id, key, expected) => {
    const choices = schemaChoices(listNodeInputSchema(objectInfo?.[workflow?.[id]?.class_type], key));
    if (!choices.length || !choices.some(value => normalizeModelName(value) === normalizeModelName(expected))) {
      missingModels.push(expected);
    }
  };
  checkModel("3", "unet_name", KLEIN_RELIGHT_MODELS.unet);
  checkModel("4", "vae_name", KLEIN_RELIGHT_MODELS.vae);
  checkModel("5", "clip_name", KLEIN_RELIGHT_MODELS.clip);
  checkModel("16", "lora_name", KLEIN_RELIGHT_MODELS.lora);
  checkModel("54", "model", KLEIN_RELIGHT_MODELS.florence);
  checkModel("55", "model", KLEIN_RELIGHT_MODELS.vision);
  return {
    ok: missingNodes.length === 0 && missingInputs.length === 0 && missingModels.length === 0,
    missingNodes: [...new Set(missingNodes)],
    missingInputs: [...new Set(missingInputs)],
    missingModels: [...new Set(missingModels)],
    availableWorkflow,
  };
}

function assertKleinRelightCapabilities(workflow, info) {
  const result = validateKleinRelightCapabilities(workflow, info);
  const missing = [...result.missingNodes, ...result.missingInputs, ...result.missingModels,
    ...GATE_NODES.filter(type => !info?.[type])];
  if (missing.length) throw new Error(`ComfyUI 溶图依赖缺失：${missing.join("、")}。`);
}

function buildKleinRelightWorkflow(template, { profile, imageName, outputPrefix, seed }) {
  const checked = validateKleinRelightTemplate(template);
  if (!checked.ok) throw new Error(`Klein 溶图模板结构无效：${checked.errors.join("；")}`);
  if (!Object.hasOwn(KLEIN_RELIGHT_PROFILES, profile)) throw new Error("溶图强度无效，请选择轻度、中度或重度。");
  const selected = KLEIN_RELIGHT_PROFILES[profile];
  if (!String(imageName || "").trim() || !String(outputPrefix || "").trim()) {
    throw new Error("溶图任务缺少原图文件名或输出标识。");
  }
  const normalizedSeed = Number(seed);
  if (!Number.isSafeInteger(normalizedSeed) || normalizedSeed < 0) throw new Error("溶图种子无效。");
  const workflow = clone(template);
  delete workflow["10"];
  delete workflow["65"].inputs.ghs_dom;
  workflow["18"].inputs.image = String(imageName);
  workflow["12"].inputs.prompt = [selected.promptNode, 0];
  workflow["16"].inputs.strength_model = selected.strengthModel;
  workflow["6"].inputs.steps = selected.steps;
  workflow["6"].inputs.seed = normalizedSeed;
  workflow["19"].inputs.filename_prefix = String(outputPrefix);
  const mapped = validateKleinRelightTemplate(workflow);
  if (!mapped.ok) throw new Error(`Klein 溶图档位映射无效：${mapped.errors.join("；")}`);
  return workflow;
}

function buildKleinRelightPreflightWorkflow(template, imageName) {
  const checked = validateKleinRelightTemplate(template);
  if (!checked.ok) throw new Error(`Klein 溶图模板结构无效：${checked.errors.join("；")}`);
  if (!String(imageName || "").trim()) throw new Error("预检缺少原图文件名。");
  const sourceIds = new Set(["90001", "90002", "90003"]);
  const pending = [["62", 0], ["66", 0]];
  while (pending.length) {
    const [id] = pending.pop();
    if (sourceIds.has(id)) continue;
    sourceIds.add(id);
    for (const value of Object.values(template[id]?.inputs || {})) {
      if (Array.isArray(value) && value.length === 2 && template[String(value[0])]) pending.push([String(value[0]), value[1]]);
    }
  }
  const workflow = Object.fromEntries([...sourceIds].filter(id => template[id]).map(id => [id, clone(template[id])]));
  delete workflow["65"].inputs.ghs_dom;
  workflow["18"].inputs.image = String(imageName);
  workflow["90001"] = { class_type: "PreviewAny", inputs: { source: ["62", 0] } };
  workflow["90002"] = { class_type: "MaskToImage", inputs: { mask: ["72", 0] } };
  workflow["90003"] = {
    class_type: "PreviewImage",
    inputs: { images: ["90002", 0] },
  };
  workflow["90004"] = {
    class_type: "PreviewImage",
    inputs: { images: ["66", 0] },
  };
  return workflow;
}

function extractRecognitionText(history, previewNodeId = "90001") {
  const output = history?.outputs?.[previewNodeId] || {};
  const values = [output.text, output.string, output.strings, output.ui?.text, output.ui?.string];
  const strings = [];
  const visit = value => {
    if (typeof value === "string") strings.push(value);
    else if (Array.isArray(value)) value.forEach(visit);
    else if (value && typeof value === "object") Object.values(value).forEach(visit);
  };
  values.forEach(visit);
  return strings.map(text => text.trim()).find(Boolean) || "";
}

function assertKleinRelightPreflight(history, maskStats) {
  const recognition = extractRecognitionText(history);
  if (!recognition || /\bunknown\b/i.test(recognition)) {
    throw new Error("未能可靠识别需要溶图的产品（UNKNOWN），已停止且未提交溶图任务。");
  }
  const pixels = Number(maskStats?.pixels || 0);
  const maskPixels = Number(maskStats?.maskPixels || 0);
  if (!Number.isSafeInteger(pixels) || pixels <= 0 || !Number.isSafeInteger(maskPixels) || maskPixels <= 0) {
    throw new Error("产品识别没有产生有效遮罩，已停止且未提交溶图任务。");
  }
  if (maskPixels / pixels >= 0.995) {
    throw new Error("产品识别遮罩覆盖几乎整张图片，已停止且未执行全图重绘。");
  }
  return { target: recognition, maskPixels, pixels };
}

module.exports = {
  KLEIN_RELIGHT_VERSION,
  KLEIN_RELIGHT_NODES,
  KLEIN_RELIGHT_MODELS,
  KLEIN_RELIGHT_PROFILES,
  FLORENCE_GROUNDING_TASK,
  FLORENCE_SEGMENTATION_TASK,
  validateKleinRelightTemplate,
  validateKleinRelightCapabilities,
  buildKleinRelightWorkflow,
  addKleinRelightGate,
  supportsFlorenceTask,
  extractFlorenceDetections,
  analyzeFlorenceDetections,
  assertKleinRelightCapabilities,
  buildKleinRelightPreflightWorkflow,
  extractRecognitionText,
  assertKleinRelightPreflight,
};
