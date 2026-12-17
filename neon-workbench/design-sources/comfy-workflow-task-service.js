"use strict";

const defaultCrypto = require("node:crypto");
const defaultFs = require("node:fs");
const path = require("node:path");
const relight = require("./klein-relight-workflow.cjs");
const videoSr = require("./kandinsky-video-sr.cjs");
const QWEN_OUTPAINT_VERSION = "qwen2.1-turbo-outpaint-v1";
const OUTPAINT_RASTER_BYTES = 512 * 1024 * 1024;
const OUTPAINT_OUTPUT_BYTES = OUTPAINT_RASTER_BYTES / 2;
const OUTPAINT_METADATA_BYTES = 64 * 1024;
const OUTPAINT_UPLOAD_BYTES = OUTPAINT_OUTPUT_BYTES + 2 * 1024 * 1024;
const KANDINSKY_SCALES = Object.freeze(["2x", "4x"]);
const KANDINSKY_NODES = Object.freeze({
  "2": "KandinskyImageSRLoader", "3": "VAELoader", "4": "LoadImage",
  "5": "KandinskyImageSRUpscale", "6": "SaveImage",
});

function createComfyWorkflowTaskService({
  mediaTaskService,
  registerMedia,
  updateTask,
  cleanupTasks,
  workflowFiles,
  comfyClient,
  comfyBackgroundRemoval,
  getImageReferenceDimensions,
  getImageDimensionsFromBuffer,
  resolveOriginalVideo,
  resolveOriginalImage,
  maxMediaUploadBytes,
  probeVideo,
  checkVideoMetadata,
  runRunningHubOutpaintTask,
  readJson,
  sendJson,
  formatErrorMessage,
  shoeSwapPrompt,
  shoeSwapApiKey,
  crypto = defaultCrypto,
  fs = defaultFs,
  now = Date.now,
} = {}) {
  for (const [name, dependency] of Object.entries({
    mediaTaskService,
    workflowFiles,
    comfyClient,
    comfyBackgroundRemoval,
    getImageReferenceDimensions,
    runRunningHubOutpaintTask,
    readJson,
    sendJson,
    formatErrorMessage,
  })) {
    if (!dependency) throw new TypeError(`ComfyUI workflow task service requires ${name}.`);
  }
  for (const name of [
    "ttp",
    "seedvr2",
    "shoeSwap",
    "outpaint",
    "runninghubOutpaint",
    "flux2KleinEdit",
    "qwenEditAngle",
    "qwenImage21Redraw",
    "removeBackground",
  ]) {
    if (!workflowFiles[name]) throw new TypeError(`ComfyUI workflow task service requires workflowFiles.${name}.`);
  }

  const updateWorkflowTask = typeof updateTask === "function"
    ? updateTask
    : (taskId, patch) => mediaTaskService.update(taskId, patch);
  const cleanupWorkflowTasks = typeof cleanupTasks === "function"
    ? cleanupTasks
    : () => mediaTaskService.cleanupExpired();

  async function saveTaskImages(taskId, comfyUrl, history, prefix, preferredIds, options = {}) {
    const owner = mediaTaskService.get(taskId)?.ownerUserId;
    const images = await comfyClient.saveHistoryImages(comfyUrl, history, prefix, preferredIds, { ...options, taskId, ownerUserId: owner });
    if (owner && registerMedia) for (const image of images) {
      const url = typeof image === "string" ? image : image.url || image.local_url;
      if (url?.startsWith("/output/")) await registerMedia(owner, { url, filename: path.basename(url) }, "image/png", { source: "generated" });
    }
    return images;
  }

  function getWorkflowFile(workflowType) {
    if (workflowType === "seedvr2") return workflowFiles.seedvr2;
    if (workflowType === "kandinsky-sr") return workflowFiles.kandinskySr;
    if (workflowType === "klein-relight") return workflowFiles.kleinRelight;
    if (workflowType === "kandinsky-video-sr") return workflowFiles.kandinskyVideoSr;
    if (workflowType === "shoe-swap") return workflowFiles.shoeSwap;
    if (workflowType === "outpaint") return workflowFiles.outpaint;
    if (workflowType === "runninghub-outpaint") return workflowFiles.runninghubOutpaint;
    if (workflowType === "flux2-klein-edit") return workflowFiles.flux2KleinEdit;
    if (workflowType === "qwen-edit-angle") return workflowFiles.qwenEditAngle;
    if (workflowType === "qwen-image21-redraw") return workflowFiles.qwenImage21Redraw;
    if (workflowType === "remove-background") return workflowFiles.removeBackground;
    return workflowFiles.ttp;
  }

  // Qwen-image2.1 的「图像编辑 / 生图」两份模板和别的 ComfyUI 模板放在同一目录。
  // 组合根优先传入显式映射；兼容旧运行时时再从已有模板目录推导。
  function qwenImage21Files() {
    const directory = workflowFiles.qwenEditAngle ? path.dirname(workflowFiles.qwenEditAngle) : "";
    return {
      directory,
      edit: workflowFiles.qwenImage21Edit || path.join(directory, "qwen-image21-edit.json"),
      generate: workflowFiles.qwenImage21Generate || path.join(directory, "qwen-image21-generate.json"),
    };
  }

  // 整合工作流里 8 个参考图槽位。TextEncodeQwenImage21.images.image_N 与提示词
  // 增强器的 图片N 共用同一组 LoadImage → ImageScaleToTotalPixels，注入时两边一起改，
  // 没用到的槽位整段删掉，模型只看到真正上传的素材。
  const QWEN_IMAGE21_REFERENCE_LIMIT = 8;
  // 编辑模板里增强器（565）的参考图输入名来自工作流导出：第一张是「图片」，
  // 其余依次是「图片2」…「图片8」；写成「图片1」会让 ComfyUI 报
  // enhance_prompt() got an unexpected keyword argument 图片1。
  const QWEN_IMAGE21_EDIT = Object.freeze({
    encoder: "497",
    enhancer: "565",
    prompt: "571",
    seed: "502",
    resolution: "13",
    // 取样用的尺寸开关（UI 里叫「自定义尺寸」）：false 时取样跟着参考图尺寸走
    // （模板里第一张参考图固定预缩放到 1.5 MP，于是出图就是 928×1664），
    // true 时用 EmptyLatentImage(479)，宽高来自 ResolutionSelector(13)——
    // 也就是应用面板上选的比例 + 分辨率。
    sizeSwitch: "482",
    save: "487",
    slots: Object.freeze([
      Object.freeze({ load: "475", scale: "532", encoderKey: "images.image_1", enhancerKey: "\u56fe\u7247" }),
      Object.freeze({ load: "505", scale: "551", encoderKey: "images.image_2", enhancerKey: "\u56fe\u72472" }),
      Object.freeze({ load: "507", scale: "552", encoderKey: "images.image_3", enhancerKey: "\u56fe\u72473" }),
      Object.freeze({ load: "506", scale: "554", encoderKey: "images.image_4", enhancerKey: "\u56fe\u72474" }),
      Object.freeze({ load: "541", scale: "553", encoderKey: "images.image_5", enhancerKey: "\u56fe\u72475" }),
      Object.freeze({ load: "542", scale: "557", encoderKey: "images.image_6", enhancerKey: "\u56fe\u72476" }),
      Object.freeze({ load: "543", scale: "556", encoderKey: "images.image_7", enhancerKey: "\u56fe\u72477" }),
      Object.freeze({ load: "544", scale: "555", encoderKey: "images.image_8", enhancerKey: "\u56fe\u72478" }),
    ]),
  });
  const QWEN_IMAGE21_GENERATE = Object.freeze({
    encoder: "522",
    prompt: "517",
    seed: "524",
    resolution: "512",
    save: "508",
  });

  function isQwenImage21EditMode(mode) {
    return String(mode || "") === "edit";
  }

  function applyQwenImage21References(workflow, uploadedNames) {
    const encoder = workflow[QWEN_IMAGE21_EDIT.encoder];
    const enhancer = workflow[QWEN_IMAGE21_EDIT.enhancer];
    if (!encoder?.inputs || !enhancer?.inputs) {
      throw new Error("Qwen-image2.1 编辑模板缺少文本编码或提示词增强节点。");
    }
    let used = 0;
    QWEN_IMAGE21_EDIT.slots.forEach((slot, index) => {
      const name = uploadedNames[index];
      if (!name) {
        delete workflow[slot.load];
        delete workflow[slot.scale];
        delete encoder.inputs[slot.encoderKey];
        delete enhancer.inputs[slot.enhancerKey];
        return;
      }
      const load = workflow[slot.load];
      const scale = workflow[slot.scale];
      if (!load?.inputs || !scale?.inputs) {
        throw new Error(`Qwen-image2.1 编辑模板缺少第 ${index + 1} 个参考图节点。`);
      }
      load.inputs.image = name;
      scale.inputs.image = [slot.load, 0];
      encoder.inputs[slot.encoderKey] = [slot.scale, 0];
      enhancer.inputs[slot.enhancerKey] = [slot.scale, 0];
      used += 1;
    });
    return used;
  }

  // 模板里的种子走一片 Seed (rgthree) 节点，KSampler 用连线读取；
  // 直接写 KSampler 会切断这条连线，所以只改种子节点自己的值。
  function applyQwenImage21Seed(workflow, seed, seedNodeId) {
    const node = workflow[seedNodeId];
    if (node?.inputs && Object.prototype.hasOwnProperty.call(node.inputs, "seed")) {
      node.inputs.seed = seed;
      return true;
    }
    return false;
  }

  function applyQwenImage21Resolution(workflow, nodeId, aspectRatio, megapixels) {
    const node = workflow[nodeId];
    if (!node?.inputs) return false;
    if (aspectRatio) node.inputs.aspect_ratio = String(aspectRatio);
    const pixels = Number(megapixels);
    if (Number.isFinite(pixels) && pixels > 0) node.inputs.megapixels = Math.min(16, Math.max(0.1, pixels));
    return true;
  }

  // 编辑模板默认跟着参考图的尺寸取样；应用面板上选了比例/分辨率，就把工作流自带的
  // 「自定义尺寸」开关打开，让出图尺寸等于用户选的那一档（不改任何连线）。
  function applyQwenImage21CustomSize(workflow, enabled = true) {
    const node = workflow[QWEN_IMAGE21_EDIT.sizeSwitch];
    if (!node?.inputs || !Object.prototype.hasOwnProperty.call(node.inputs, "switch")) return false;
    node.inputs.switch = Boolean(enabled);
    return true;
  }

  async function handleQwenImage21(req, res) {
    try {
      const files = qwenImage21Files();
      const payload = await readJson(req);
      const images = (Array.isArray(payload.images) ? payload.images : [payload.image])
        .map((item) => (typeof item === "string" ? item : item?.url || item?.value || ""))
        .filter(Boolean);
      if (images.length > QWEN_IMAGE21_REFERENCE_LIMIT) {
        sendJson(res, 400, { error: `Qwen-image2.1 最多支持 ${QWEN_IMAGE21_REFERENCE_LIMIT} 张参考图。` });
        return;
      }
      const mode = images.length ? "edit" : "generate";
      const workflowFile = isQwenImage21EditMode(mode) ? files.edit : files.generate;
      if (!fs.existsSync(workflowFile)) {
        sendJson(res, 500, { error: `缺少 Qwen-image2.1 ${mode === "edit" ? "图像编辑" : "生图"}工作流模板。` });
        return;
      }

      cleanupWorkflowTasks();
      const taskId = crypto.randomUUID();
      mediaTaskService.set(taskId, {
        id: taskId,
        ownerUserId: req.auth?.user?.id,
        status: "queued",
        progress: 5,
        message: "任务已创建，准备提交 ComfyUI...",
        created_at: now(),
        updated_at: now(),
        images: [],
        comfy_mode: mode,
      });

      runQwenImage21Task(taskId, { ...payload, images }, mode).catch((error) => {
        updateWorkflowTask(taskId, {
          status: "failed",
          progress: 0,
          message: `Qwen-image2.1 ${mode === "edit" ? "图像编辑" : "生图"}失败：${formatErrorMessage(error)}`,
          error: formatErrorMessage(error),
        });
      });

      sendJson(res, 202, { task_id: taskId, mode });
    } catch (error) {
      sendJson(res, 500, { error: formatErrorMessage(error) });
    }
  }

  async function handleQwenImage21Redraw(req, res) {
    try {
      const workflowFile = workflowFiles.qwenImage21Redraw;
      if (!fs.existsSync(workflowFile)) {
        sendJson(res, 500, { error: "缺少 Qwen-image2.1 重绘工作流模板。" });
        return;
      }
      const payload = await readJson(req);
      const image = typeof payload.image === "string" ? payload.image : payload.image?.url || payload.image?.value || "";
      const mask = typeof payload.mask_image === "string" ? payload.mask_image : payload.mask_image?.url || payload.mask_image?.value || "";
      if (!image) { sendJson(res, 400, { error: "缺少原图。" }); return; }
      if (!mask) { sendJson(res, 400, { error: "缺少遮罩，请先绘制需要处理的区域。" }); return; }
      cleanupWorkflowTasks();
      const taskId = crypto.randomUUID();
      mediaTaskService.set(taskId, {
        id: taskId,
        ownerUserId: req.auth?.user?.id,
        status: "queued",
        progress: 5,
        message: "任务已创建，准备提交重绘工作流...",
        created_at: now(),
        updated_at: now(),
        images: [],
        comfy_mode: "qwen-image21-redraw",
      });
      runQwenImage21RedrawTask(taskId, { ...payload, image, mask_image: mask }).catch((error) => {
        updateWorkflowTask(taskId, {
          status: "failed",
          progress: 0,
          message: `重绘失败：${formatErrorMessage(error)}`,
          error: formatErrorMessage(error),
        });
      });
      sendJson(res, 202, { task_id: taskId, mode: String(payload.prompt || "").trim() ? "redraw" : "remove" });
    } catch (error) {
      sendJson(res, 500, { error: formatErrorMessage(error) });
    }
  }

  async function runQwenImage21RedrawTask(taskId, payload) {
    updateWorkflowTask(taskId, { status: "running", progress: 10, message: "正在上传原图和遮罩到 ComfyUI..." });
    const comfyUrl = comfyClient.normalizeUrl(payload.comfy_url);
    const uploadToken = makeUploadToken(taskId);
    const uploadedImage = await comfyClient.uploadDataUrl(comfyUrl, payload.image, makeUploadFilename(payload.name || "qwen_redraw_input.png", uploadToken));
    const uploadedMask = await comfyClient.uploadDataUrl(comfyUrl, payload.mask_image, makeUploadFilename(payload.mask_name || "qwen_redraw_mask.png", `${uploadToken}_mask`));
    const workflow = JSON.parse(fs.readFileSync(workflowFiles.qwenImage21Redraw, "utf8"));
    if (!workflow["193"]?.inputs || !workflow["22"]?.inputs || !workflow["262"]?.inputs) {
      throw new Error("重绘工作流缺少原图、提示词或判断输出节点。 ");
    }
    workflow["193"].inputs.image = uploadedImage.name;
    workflow["22"].inputs.Text = String(payload.prompt || "").trim();
    const maskNodeId = "290";
    workflow[maskNodeId] = {
      inputs: { image: uploadedMask.name, "保留透明通道": false },
      class_type: "LoadImageGoohai",
      _meta: { title: "加载重绘遮罩" },
    };
    replaceWorkflowReference(workflow, "193", 1, maskNodeId, 1);
    if (workflow["38"]?.inputs) workflow["38"].inputs.filename_prefix = `qwen_image21_redraw_${now()}`;
    updateWorkflowTask(taskId, { progress: 30, message: "正在提交 Qwen-image2.1 重绘队列..." });
    const promptId = await comfyClient.submitPrompt(comfyUrl, workflow);
    updateWorkflowTask(taskId, { progress: 38, message: "ComfyUI 已接收重绘任务，正在处理...", prompt_id: promptId, input: uploadedImage.name, mask: uploadedMask.name });
    const history = await comfyClient.waitForHistory(comfyUrl, promptId, (status) => updateWorkflowTask(taskId, {
      ...status,
      message: status.message || "ComfyUI 正在处理重绘...",
    }));
    updateWorkflowTask(taskId, { progress: 94, message: "ComfyUI 已完成，正在保存重绘结果..." });
    // The workflow routes the selected branch through 262, then writes the
    // actual final image in SaveImage node 38. Intermediate IMAGE outputs are
    // not guaranteed to be present in ComfyUI history, so read the saved
    // result node instead of treating the branch selector as the output.
    const images = await saveTaskImages(taskId, comfyUrl, history, `qwen_image21_redraw_${now()}_`, ["38"], { strictPreferred: true, lastOnly: true });
    if (!images.length) throw new Error("ComfyUI 完成，但没有找到重绘结果。");
    updateWorkflowTask(taskId, { status: "success", progress: 100, message: String(payload.prompt || "").trim() ? "局部重绘完成。" : "移除完成。", images, comfy: comfyUrl });
  }

  async function runQwenImage21Task(taskId, payload, mode) {
    const edit = isQwenImage21EditMode(mode);
    const files = qwenImage21Files();
    const workflowFile = edit ? files.edit : files.generate;
    const comfyUrl = comfyClient.normalizeUrl(payload.comfy_url);
    const uploadToken = makeUploadToken(taskId);

    const names = [];
    if (edit) {
      updateWorkflowTask(taskId, { status: "running", progress: 10, message: "正在上传参考图到 ComfyUI..." });
      const sources = payload.images || [];
      for (const [index, source] of sources.entries()) {
        const provided = Array.isArray(payload.names) ? payload.names[index] : "";
        const uploaded = await comfyClient.uploadDataUrl(
          comfyUrl,
          source,
          makeUploadFilename(provided || `qwen_image21_reference_${index + 1}.png`, `${uploadToken}_${index + 1}`),
        );
        names.push(uploaded.name);
      }
    } else {
      updateWorkflowTask(taskId, { status: "running", progress: 10, message: "正在准备 Qwen-image2.1 生图工作流..." });
    }

    const workflow = JSON.parse(fs.readFileSync(workflowFile, "utf8"));
    const seed = Number(payload.seed || crypto.randomInt(1, 2147483647));
    const prompt = String(payload.prompt || "").trim();

    updateWorkflowTask(taskId, { progress: 22, message: "正在准备 Qwen-image2.1 工作流..." });
    if (edit) {
      if (!workflow[QWEN_IMAGE21_EDIT.prompt]?.inputs) {
        throw new Error("Unsupported Qwen-image2.1 edit workflow: prompt node 571 was not found.");
      }
      workflow[QWEN_IMAGE21_EDIT.prompt].inputs.value = prompt;
      applyQwenImage21References(workflow, names);
      applyQwenImage21Seed(workflow, seed, QWEN_IMAGE21_EDIT.seed);
      const sized = applyQwenImage21Resolution(workflow, QWEN_IMAGE21_EDIT.resolution, payload.aspect_ratio, payload.megapixels);
      // 只有真的带上了尺寸参数，才把取样尺寸从「跟随参考图」切到「自定义尺寸」；
      // 不带尺寸的调用仍按模板默认走参考图尺寸。
      const hasSize = Boolean(payload.aspect_ratio) || Number(payload.megapixels) > 0;
      if (sized && hasSize) applyQwenImage21CustomSize(workflow, true);
      const outputPrefix = `qwen_image21_edit_${now()}`;
      if (workflow[QWEN_IMAGE21_EDIT.save]?.inputs) workflow[QWEN_IMAGE21_EDIT.save].inputs.filename_prefix = outputPrefix;
      updateWorkflowTask(taskId, {
        progress: 30,
        message: "正在提交 Qwen-image2.1 图像编辑队列...",
        reference_count: names.length,
        seed,
        input: names[0] || "",
      });
      const promptId = await comfyClient.submitPrompt(comfyUrl, workflow);
      updateWorkflowTask(taskId, {
        progress: 38,
        message: "ComfyUI 已接收 Qwen-image2.1 图像编辑任务，正在处理...",
        prompt_id: promptId,
      });
      const history = await comfyClient.waitForHistory(comfyUrl, promptId, (status) => updateWorkflowTask(taskId, {
        ...status,
        message: status.message || "ComfyUI 正在处理 Qwen-image2.1 图像编辑...",
      }));
      updateWorkflowTask(taskId, { progress: 94, message: "ComfyUI 已完成，正在保存 Qwen-image2.1 结果..." });
      const images = await saveTaskImages(taskId, 
        comfyUrl,
        history,
        `qwen_image21_edit_${now()}_`,
        [QWEN_IMAGE21_EDIT.save],
        { strictPreferred: true, lastOnly: true, filenamePrefix: outputPrefix },
      );
      if (!images.length) throw new Error("ComfyUI 完成，但没有找到 Qwen-image2.1 编辑结果。");
      updateWorkflowTask(taskId, {
        status: "success",
        progress: 100,
        message: "Qwen-image2.1 图像编辑完成。",
        images,
        comfy: comfyUrl,
      });
      return;
    }

    if (!workflow[QWEN_IMAGE21_GENERATE.prompt]?.inputs) {
      throw new Error("Unsupported Qwen-image2.1 generate workflow: prompt node 517 was not found.");
    }
    workflow[QWEN_IMAGE21_GENERATE.prompt].inputs.value = prompt;
    applyQwenImage21Seed(workflow, seed, QWEN_IMAGE21_GENERATE.seed);
    applyQwenImage21Resolution(workflow, QWEN_IMAGE21_GENERATE.resolution, payload.aspect_ratio, payload.megapixels);
    const outputPrefix = `qwen_image21_${now()}`;
    if (workflow[QWEN_IMAGE21_GENERATE.save]?.inputs) workflow[QWEN_IMAGE21_GENERATE.save].inputs.filename_prefix = outputPrefix;
    updateWorkflowTask(taskId, {
      progress: 30,
      message: "正在提交 Qwen-image2.1 生图队列...",
      seed,
    });
    const promptId = await comfyClient.submitPrompt(comfyUrl, workflow);
    updateWorkflowTask(taskId, {
      progress: 38,
      message: "ComfyUI 已接收 Qwen-image2.1 生图任务，正在处理...",
      prompt_id: promptId,
    });
    const history = await comfyClient.waitForHistory(comfyUrl, promptId, (status) => updateWorkflowTask(taskId, {
      ...status,
      message: status.message || "ComfyUI 正在处理 Qwen-image2.1 生图...",
    }));
    updateWorkflowTask(taskId, { progress: 94, message: "ComfyUI 已完成，正在保存 Qwen-image2.1 结果..." });
    const images = await saveTaskImages(taskId, 
      comfyUrl,
      history,
      `qwen_image21_${now()}_`,
      [QWEN_IMAGE21_GENERATE.save],
      { strictPreferred: true, lastOnly: true, filenamePrefix: outputPrefix },
    );
    if (!images.length) throw new Error("ComfyUI 完成，但没有找到 Qwen-image2.1 生图结果。");
    updateWorkflowTask(taskId, {
      status: "success",
      progress: 100,
      message: "Qwen-image2.1 生图完成。",
      images,
      comfy: comfyUrl,
    });
  }

  function readOutpaintSnapshot(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on("data", chunk => {
        size += chunk.length;
        if (size > OUTPAINT_UPLOAD_BYTES) {
          chunks.length = 0;
          reject(Object.assign(new Error("扩图 PNG 超过上传内存预算，请缩小扩图范围后重试。"), { status: 413 }));
          return;
        }
        chunks.push(chunk);
      });
      req.once("error", reject);
      req.once("end", () => {
        if (size > OUTPAINT_UPLOAD_BYTES) return;
        try {
          const body = Buffer.concat(chunks, size);
          const length = body.length >= 4 ? body.readUInt32BE(0) : 0;
          if (!length || length > OUTPAINT_METADATA_BYTES || length + 4 >= body.length) throw new Error();
          const metadata = JSON.parse(body.toString("utf8", 4, 4 + length));
          if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) throw new Error();
          // Only the legacy JSON path accepts a configurable ComfyUI address.
          resolve({ geometry: metadata.geometry, prompt: metadata.prompt, image: body.subarray(4 + length) });
        } catch {
          reject(Object.assign(new Error("扩图上传内容不完整或构图参数格式无效。"), { status: 400 }));
        }
      });
    });
  }

  async function handleUpscale(req, res, workflowType = "ttp") {
    try {
      const workflowFile = getWorkflowFile(workflowType);
      const video = workflowType === "kandinsky-video-sr";
      const blend = workflowType === "klein-relight";
      if (req.method === "GET" && (video || blend)) {
        try {
          if (video) {
            if (typeof probeVideo !== "function" || typeof checkVideoMetadata !== "function") throw new Error("宿主没有配置视频元数据验证组件。");
            await checkVideoMetadata();
          }
          await prepareMediaToolWorkflow(workflowType, comfyClient.normalizeUrl());
          sendJson(res, 200, { available: true, ...(video ? { scales: videoSr.SCALES } : {
            profiles: Object.keys(relight.KLEIN_RELIGHT_PROFILES), workflow_version: relight.KLEIN_RELIGHT_VERSION,
          }) });
        } catch (error) {
          sendJson(res, 503, { available: false, code: "plugin_unavailable", error: formatErrorMessage(error) });
        }
        return;
      }
      if (req.method === "GET" && workflowType === "kandinsky-sr") {
        try {
          await prepareKandinskyWorkflow(comfyClient.normalizeUrl());
          sendJson(res, 200, { available: true, scales: KANDINSKY_SCALES });
        } catch (error) {
          sendJson(res, 503, { available: false, code: "plugin_unavailable", error: formatErrorMessage(error) });
        }
        return;
      }
      if (req.method === "GET" && workflowType === "outpaint") {
        const available = fs.existsSync(workflowFile);
        sendJson(res, available ? 200 : 503, {
          available,
          workflow_version: QWEN_OUTPAINT_VERSION,
          binary_snapshot: true,
          ...(available ? {} : { error: "开发宿主缺少 Qwen2.1 Turbo 扩图模板。" }),
        });
        return;
      }
      if (req.method === "GET" && workflowType === "seedvr2") {
        try {
          const workflow = JSON.parse(fs.readFileSync(workflowFile, "utf8"));
          const required = ["26", "40", "41", "42", "80"].map(id => workflow[id]?.class_type);
          if (required.some(type => !type)) throw new Error("workflow incomplete");
          const nodes = await comfyClient.fetchObjectInfo(comfyClient.normalizeUrl());
          if (required.some(type => !Object.hasOwn(nodes || {}, type))) throw new Error("workflow nodes missing");
          sendJson(res, 200, { available: true, resolutions: [2048, 4096] });
        } catch {
          sendJson(res, 503, { available: false, code: "plugin_unavailable", error: "图片超清暂不可用，请检查 ComfyUI 连接和 SeedVR2 工作流。" });
        }
        return;
      }
      // 抠图默认不带工作流文件：运行时会按目标 ComfyUI 实际安装的抠图节点自动组装。
      if (workflowType !== "remove-background" && (!workflowFile || !fs.existsSync(workflowFile))) {
        sendJson(res, 500, { error: workflowType === "kandinsky-sr" ? "开发宿主缺少 KandinskySR 2.0 高清模板。" : `${workflowType} workflow file is missing.` });
        return;
      }

      const binaryOutpaint = workflowType === "outpaint"
        && req.headers?.["content-type"]?.split(";")[0] === "application/octet-stream";
      const payload = binaryOutpaint ? await readOutpaintSnapshot(req) : await readJson(req);
      if (video && (!videoSr.SCALES.includes(payload.scale) || typeof payload.video !== "string")
          || blend && !Object.hasOwn(relight.KLEIN_RELIGHT_PROFILES, payload.profile)) {
        sendJson(res, 400, { error: video ? "请选择 2x 或 4x 及有效的视频原件。" : "请选择轻度、中度或重度溶图。" });
        return;
      }
      if (workflowType === "kandinsky-sr" && !KANDINSKY_SCALES.includes(payload.scale ?? "4x")) {
        sendJson(res, 400, { error: "高清放大倍率仅支持 2x 或 4x。" });
        return;
      }
      if (workflowType === "shoe-swap" && (!payload.person_image || !payload.shoe_image)) {
        sendJson(res, 400, { error: "Missing person image or shoe image." });
        return;
      }
      if (!video && workflowType !== "shoe-swap" && !payload.image) {
        sendJson(res, 400, { error: "Missing image." });
        return;
      }

      cleanupWorkflowTasks();
      const requestId = binaryOutpaint ? req.headers["x-bendo-outpaint-id"]
        : video || blend ? payload.request_id : "";
      if (requestId && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(requestId)) {
        sendJson(res, 400, { error: "任务请求 ID 无效。" });
        return;
      }
      const taskId = requestId || crypto.randomUUID();
      const existing = requestId && mediaTaskService.get(taskId);
      if (existing) {
        if (existing.workflow_type !== workflowType || existing.ownerUserId !== req.auth?.user?.id
            || (video || blend) && !matchesMediaToolRequest(existing, payload)) {
          sendJson(res, 409, { error: "任务请求 ID 已被占用。" });
          return;
        }
        sendJson(res, 202, { task_id: taskId });
        return;
      }
      if (video || blend) {
        const resolve = video ? resolveOriginalVideo : resolveOriginalImage;
        const source = await resolve(req.auth?.user?.id, video ? payload.video : payload.image);
        payload.originalFile = source.file;
        payload.source_asset_id = source.assetId;
        // Resolving the asset can suspend on an ACL check. Recheck before reserving the ID.
        const accepted = requestId && mediaTaskService.get(taskId);
        if (accepted) {
          if (accepted.workflow_type !== workflowType || accepted.ownerUserId !== req.auth?.user?.id
              || !matchesMediaToolRequest(accepted, payload)) {
            sendJson(res, 409, { error: "任务请求 ID 已被占用。" });
          } else sendJson(res, 202, { task_id: taskId });
          return;
        }
      }
      if (binaryOutpaint) {
        try { freezeOutpaintGeometry(payload); }
        catch (error) {
          sendJson(res, 400, { error: formatErrorMessage(error) });
          return;
        }
      }
      mediaTaskService.set(taskId, {
        id: taskId,
        ...(workflowType === "outpaint" || video || blend ? { workflow_type: workflowType, stage: "prepare" } : {}),
        ...(video || blend ? { request_signature: mediaToolRequestSignature(payload) } : {}),
        ownerUserId: req.auth?.user?.id,
        status: "queued",
        progress: 5,
        message: "任务已创建，准备提交 ComfyUI...",
        created_at: now(),
        updated_at: now(),
        images: [],
      });

      const taskLabel = ({ "remove-background": "抠图", outpaint: "扩图", "kandinsky-sr": "高清",
        "kandinsky-video-sr": "视频放大", "klein-relight": "溶图" })[workflowType] || "放大";
      runTask(taskId, { ...payload, workflowType }).catch((error) => {
        updateWorkflowTask(taskId, {
          status: "failed",
          progress: 0,
          message: `${taskLabel}失败：${formatErrorMessage(error)}`,
          error: formatErrorMessage(error),
          ...(workflowType === "outpaint" ? { retry_safe: mediaTaskService.get(taskId)?.stage !== "submit"
            && !mediaTaskService.get(taskId)?.prompt_id } : {}),
          ...(video || blend ? { retry_safe: ["prepare", "upload"].includes(mediaTaskService.get(taskId)?.stage)
            || error.retrySafe === true } : {}),
        });
      });

      sendJson(res, 202, { task_id: taskId });
    } catch (error) {
      sendJson(res, error.statusCode || error.status || 500, { error: formatErrorMessage(error) });
    }
  }

  function handleUpscaleStatus(req, res) {
    try {
      const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
      const taskId = url.searchParams.get("id");
      const task = mediaTaskService.get(taskId);
      if (!task) {
        sendJson(res, 404, { error: "Upscale task was not found." });
        return;
      }
      if (task.ownerUserId && task.ownerUserId !== req.auth?.user?.id) {
        sendJson(res, 403, { error: "无权访问此生成任务。" }); return;
      }
      if (task.request_signature) {
        const { request_signature: _signature, ...publicTask } = task;
        sendJson(res, 200, publicTask);
      } else sendJson(res, 200, task);
    } catch (error) {
      sendJson(res, 500, { error: formatErrorMessage(error) });
    }
  }

  function mediaToolRequestSignature(payload) {
    return JSON.stringify([payload.video || payload.image, payload.scale || payload.profile, payload.source_node_id, payload.board_id]);
  }

  function matchesMediaToolRequest(task, payload) {
    return task.request_signature === mediaToolRequestSignature(payload);
  }

  async function runTask(taskId, payload) {
    if (payload.workflowType === "klein-relight") return runKleinRelightTask(taskId, payload);
    if (payload.workflowType === "kandinsky-video-sr") return runVideoSrTask(taskId, payload);
    if (payload.workflowType === "kandinsky-sr") {
      await runKandinskyTask(taskId, payload);
      return;
    }
    if (payload.workflowType === "shoe-swap") {
      await runShoeSwapTask(taskId, payload);
      return;
    }
    if (payload.workflowType === "outpaint") {
      await runOutpaintTask(taskId, payload);
      return;
    }
    if (payload.workflowType === "runninghub-outpaint") {
      await runRunningHubOutpaintTask(taskId, payload);
      return;
    }
    if (payload.workflowType === "flux2-klein-edit") {
      await runFlux2KleinEditTask(taskId, payload);
      return;
    }
    if (payload.workflowType === "qwen-edit-angle") {
      await runQwenEditAngleTask(taskId, payload);
      return;
    }
    if (payload.workflowType === "remove-background") {
      await runComfyBackgroundRemovalTask(taskId, payload);
      return;
    }

    updateWorkflowTask(taskId, { status: "running", progress: 10, message: "正在上传图片到 ComfyUI..." });
    const comfyUrl = comfyClient.normalizeUrl(payload.comfy_url);
    const uploaded = await comfyClient.uploadDataUrl(comfyUrl, payload.image, payload.name || "upscale_input.png");
    const isSeedVr2 = payload.workflowType === "seedvr2";
    const workflowFile = isSeedVr2 ? workflowFiles.seedvr2 : workflowFiles.ttp;
    const workflow = JSON.parse(fs.readFileSync(workflowFile, "utf8"));
    const seed = Number(payload.seed || crypto.randomInt(1, 2147483647));
    const requestedResolution = payload.resolution ? Number(payload.resolution) : null;
    const batchSize = Number(payload.batch_size || 5);
    const inputDimensions = getImageReferenceDimensions(payload.image);

    updateWorkflowTask(taskId, { progress: 20, message: `正在准备 ${isSeedVr2 ? "SeedVR2" : "TTP"} 放大工作流...` });
    if (isSeedVr2 && requestedResolution && requestedResolution > 4096) {
      throw new Error("SeedVR2 当前工作流最高支持 4K，请选择 2K 或 4K。");
    }
    if (isSeedVr2 && workflow["80"]?.inputs && workflow["41"]?.inputs) {
      workflow["80"].inputs.image = uploaded.name;
      workflow["41"].inputs.seed = seed;
      if (requestedResolution) {
        workflow["41"].inputs.resolution = requestedResolution;
        workflow["41"].inputs.max_resolution = requestedResolution;
      }
      if (workflow["26"]?.inputs) workflow["26"].inputs.filename_prefix = `seedvr2_upscale_${now()}`;
    } else if (workflow["10"]?.inputs && workflow["11"]?.inputs) {
      workflow["10"].inputs.image = uploaded.name;
      if (requestedResolution) {
        // Output resolution is independent of model multiplier. Keep the workflow's
        // configured model instead of assuming another model is installed.
        const modelScale = getUpscaleModelFactor(workflow["12"]?.inputs?.model_name);
        const inputLongEdge = Math.max(inputDimensions?.width || 0, inputDimensions?.height || 0);
        const preScaleLength = Math.max(
          1024,
          inputLongEdge || Math.round(requestedResolution / modelScale),
          Math.round(requestedResolution / modelScale),
        );
        workflow["11"].inputs.scale_to_length = preScaleLength;
        workflow["11"].inputs.scale_to_side = "longest";
        ensureTtpFinalResizeNode(workflow, requestedResolution);
      }
      if (workflow["25"]?.inputs) workflow["25"].inputs.seed = seed;
      if (workflow["50"]?.inputs) workflow["50"].inputs.seed = seed;
      if (workflow["32"]?.inputs) workflow["32"].inputs.filename_prefix = `ttp_upscale_${now()}`;
    } else if (workflow["1076"]?.inputs && workflow["1017"]?.inputs) {
      workflow["1076"].inputs.image = uploaded.name;
      workflow["1017"].inputs.seed = seed;
      workflow["1017"].inputs.new_resolution = requestedResolution;
      workflow["1017"].inputs.batch_size = batchSize;
      if (workflow["1078"]?.inputs) workflow["1078"].inputs.filename_prefix = `seedvr2_${now()}`;
    } else {
      throw new Error("Unsupported upscale workflow: input/upscale nodes were not found.");
    }

    updateWorkflowTask(taskId, { progress: 28, message: "正在提交 ComfyUI 队列..." });
    const promptId = await comfyClient.submitPrompt(comfyUrl, workflow);
    updateWorkflowTask(taskId, {
      progress: 35,
      message: "ComfyUI 已接收任务，正在排队或运行...",
      prompt_id: promptId,
      seed,
      resolution: isSeedVr2 ? workflow["41"]?.inputs?.resolution : requestedResolution,
      max_resolution: workflow["41"]?.inputs?.max_resolution,
      upscale_model: workflow["12"]?.inputs?.model_name,
      pre_upscale_length: workflow["11"]?.inputs?.scale_to_length,
      pre_upscale_side: workflow["11"]?.inputs?.scale_to_side,
      batch_size: isSeedVr2 ? workflow["41"]?.inputs?.batch_size : batchSize,
      input: uploaded.name,
    });

    const history = await comfyClient.waitForHistory(comfyUrl, promptId, (status) => updateWorkflowTask(taskId, status));
    updateWorkflowTask(taskId, { progress: 94, message: "ComfyUI 已完成，正在保存高清图片..." });
    const preferredOutputIds = isSeedVr2 ? ["26", "1078"] : ["32"];
    const images = await saveTaskImages(taskId, comfyUrl, history, `upscale_${now()}_`, preferredOutputIds);
    if (!images.length) throw new Error("ComfyUI completed, but no output image was found.");

    updateWorkflowTask(taskId, {
      status: "success",
      progress: 100,
      message: "放大完成。",
      images,
      comfy: comfyUrl,
    });
  }

  async function prepareMediaToolWorkflow(type, comfyUrl, { withInfo = false } = {}) {
    const file = getWorkflowFile(type);
    if (!file || !fs.existsSync(file)) throw new Error("当前宿主缺少任务工作流模板。");
    const template = JSON.parse(fs.readFileSync(file, "utf8"));
    const info = await comfyClient.fetchObjectInfo(comfyUrl);
    if (type === "kandinsky-video-sr") return withInfo ? { template: videoSr.prepareVideoSrWorkflow(template, info), info } : videoSr.prepareVideoSrWorkflow(template, info);
    relight.assertKleinRelightCapabilities(template, info);
    return withInfo ? { template, info } : template;
  }

  async function uploadOriginalMedia(taskId, comfyUrl, file, mime) {
    const size = (await fs.promises.stat(file)).size;
    if (!size || size > maxMediaUploadBytes) throw new Error("原件为空或超过宿主的媒体传输大小限制。");
    const blob = await fs.openAsBlob(file, { type: mime });
    const filename = makeUploadFilename(path.basename(file), makeUploadToken(taskId));
    const uploaded = await comfyClient.uploadFile(comfyUrl, { blob, filename });
    if (!uploaded?.name) throw new Error("ComfyUI 未返回上传文件名。");
    return uploaded.subfolder ? `${uploaded.subfolder}/${uploaded.name}` : uploaded.name;
  }

  async function submitMediaTool(taskId, comfyUrl, workflow) {
    updateWorkflowTask(taskId, { stage: "submit", message: "正在提交 ComfyUI 工作流…" });
    const promptId = await comfyClient.submitPrompt(comfyUrl, workflow);
    updateWorkflowTask(taskId, { stage: "generation", prompt_id: promptId, message: "ComfyUI 已接收任务，正在排队或执行…" });
    const history = await comfyClient.waitForHistory(comfyUrl, promptId, state => updateWorkflowTask(taskId, state), { reportProgress: false });
    return { promptId, history };
  }

  async function runKleinRelightTask(taskId, payload) {
    const comfyUrl = comfyClient.normalizeUrl();
    const profile = relight.KLEIN_RELIGHT_PROFILES[payload.profile];
    if (!profile) throw new Error("溶图强度无效。");
    updateWorkflowTask(taskId, { status: "running", message: "正在检查溶图工作流和原图…" });
    const { template, info: objectInfo } = await prepareMediaToolWorkflow("klein-relight", comfyUrl, { withInfo: true });
    const fileSize = (await fs.promises.stat(payload.originalFile)).size;
    if (!fileSize || fileSize > maxMediaUploadBytes) throw new Error("原图为空或超过宿主的媒体传输大小限制。");
    const source = getImageDimensionsFromBuffer(await fs.promises.readFile(payload.originalFile));
    if (!source?.width || !source?.height) throw new Error("无法读取当前原图尺寸。");
    const prefix = `klein_relight_${makeUploadToken(taskId)}`;
    const seed = crypto.randomInt(0, 2 ** 32);
    updateWorkflowTask(taskId, { stage: "upload", message: "正在上传原图到 ComfyUI…" });
    const imageName = await uploadOriginalMedia(taskId, comfyUrl, payload.originalFile);
    const submitAttempt = async (attemptPrefix, gateOptions = {}) => {
      const workflow = relight.addKleinRelightGate(relight.buildKleinRelightWorkflow(template, {
        profile: profile.id, seed, imageName, outputPrefix: attemptPrefix,
      }), gateOptions);
      return submitMediaTool(taskId, comfyUrl, workflow);
    };

    let activePrefix = prefix;
    let { promptId, history } = await submitAttempt(activePrefix);
    let target = relight.extractRecognitionText(history, "63");
    const hasRecognizedTarget = Boolean(target && !/\bunknown\b/i.test(target));
    const detections = relight.extractFlorenceDetections(history, "90009");
    const analysis = relight.analyzeFlorenceDetections(detections, source.width, source.height);
    const hasOutput = Boolean(history.outputs?.["19"]?.images?.length);
    const hasGrownMask = Boolean(history.outputs?.["74"]?.images?.length);
    const shouldFilterOversized = hasRecognizedTarget
      && analysis.oversizedIndices.length > 0
      && analysis.validIndices.length > 0;
    const shouldShrinkGrowthForLargeSubject = !hasOutput
      && hasRecognizedTarget
      && hasGrownMask
      && analysis.oversizedIndices.length === 0
      && analysis.validIndices.length > 0
      && analysis.recommendedGrowth < 25;

    if (shouldFilterOversized || shouldShrinkGrowthForLargeSubject) {
      updateWorkflowTask(taskId, {
        stage: "submit",
        message: shouldFilterOversized
          ? `检测到误框背景区域，正在精准过滤产品区域（${target}）并重试溶图…`
          : `主体占画面较大，正在收窄遮罩外扩比例并重试溶图…`,
      });
      activePrefix = `${prefix}_f1`;
      ({ promptId, history } = await submitAttempt(activePrefix, {
        outputMaskSelect: analysis.validIndices.join(","),
        growthPercent: analysis.recommendedGrowth,
        checkRawMaskOnly: true,
      }));
      target = relight.extractRecognitionText(history, "63") || target;
    }

    if (!history.outputs?.["19"]?.images?.length
      && hasRecognizedTarget
      && relight.supportsFlorenceTask(objectInfo, relight.FLORENCE_SEGMENTATION_TASK)) {
      updateWorkflowTask(taskId, {
        stage: "submit",
        message: `常规框选未命中有效产品区域（${target}），正在切换精细分割重试溶图…`,
      });
      activePrefix = `${prefix}_seg`;
      ({ promptId, history } = await submitAttempt(activePrefix, {
        florenceTask: relight.FLORENCE_SEGMENTATION_TASK,
        outputMaskSelect: "",
        growthPercent: 12,
        checkRawMaskOnly: false,
      }));
      target = relight.extractRecognitionText(history, "63") || target;
    }

    if (!history.outputs?.["19"]?.images?.length) {
      const finalHasGrownMask = Boolean(history.outputs?.["74"]?.images?.length);
      const failureMessage = !target || /\bunknown\b/i.test(target)
        ? "未能识别画面中的主体产品，已停止局部采样。"
        : !finalHasGrownMask
          ? `已识别产品（${target}），但未定位到有效产品区域。`
          : `产品定位区域过大（几乎覆盖全图，识别词：${target}），已停止溶图以防破坏背景。`;
      throw Object.assign(new Error(failureMessage), { retrySafe: true });
    }
    const sample = await comfyClient.readHistoryImageDimensions(comfyUrl, history, "90004", getImageDimensionsFromBuffer);
    if (!sample?.width || !sample?.height || Math.max(sample.width, sample.height) > 2048) {
      throw new Error("无法验证溶图局部采样尺寸或采样长边超过 2048px。");
    }
    updateWorkflowTask(taskId, { stage: "save", message: "正在保存并核对原分辨率溶图结果…" });
    const images = await comfyClient.saveHistoryImages(comfyUrl, history, `${activePrefix}_`, ["19"], {
      strictPreferred: true, lastOnly: true, taskId, ownerUserId: mediaTaskService.get(taskId)?.ownerUserId,
    });
    const output = images[0] && getImageReferenceDimensions(images[0]);
    if (output?.width !== source.width || output?.height !== source.height) {
      throw new Error("溶图输出尺寸与原始图片不一致，未写入画布。");
    }
    const owner = mediaTaskService.get(taskId)?.ownerUserId;
    const asset = owner && await registerMedia(owner, { url: images[0], filename: path.basename(images[0]) }, "image/png", { source: "generated" });
    updateWorkflowTask(taskId, { status: "success", progress: 100, message: "溶图完成。", images, asset_id: asset?.id,
      tool_metadata: { workflowVersion: relight.KLEIN_RELIGHT_VERSION, promptId, profile: profile.id,
        sourceAssetId: payload.source_asset_id, sourceNodeId: payload.source_node_id, prompt: template[profile.promptNode].inputs.value,
        strengthModel: profile.strengthModel, steps: profile.steps, seed, source, sample, output },
    });
  }

  async function runVideoSrTask(taskId, payload) {
    const comfyUrl = comfyClient.normalizeUrl();
    updateWorkflowTask(taskId, { status: "running", message: "正在检查视频放大工作流和源视频…" });
    const template = await prepareMediaToolWorkflow("kandinsky-video-sr", comfyUrl);
    const source = await probeVideo(payload.originalFile);
    const target = videoSr.validateVideoSrSource(source, payload.scale);
    const prefix = `kandinsky_video_sr_${makeUploadToken(taskId)}`;
    updateWorkflowTask(taskId, { stage: "upload", message: "正在上传原视频到 ComfyUI…" });
    const input = await uploadOriginalMedia(taskId, comfyUrl, payload.originalFile, "video/mp4");
    const workflow = videoSr.buildVideoSrWorkflow(template, { scale: payload.scale, input, prefix: `video/${prefix}` });
    const { promptId, history } = await submitMediaTool(taskId, comfyUrl, workflow);
    updateWorkflowTask(taskId, { stage: "save", message: "正在保存视频并核对尺寸、帧率和音轨…" });
    let output;
    const videos = await comfyClient.saveHistoryVideos(comfyUrl, history, `${prefix}_`, ["24"], {
      taskId, ownerUserId: mediaTaskService.get(taskId)?.ownerUserId,
      stream: true, maxBytes: maxMediaUploadBytes,
      validate: async filename => {
        output = await probeVideo(filename);
        videoSr.validateVideoSrResult(source, output, target);
      },
    });
    if (videos.length !== 1) throw new Error("ComfyUI 节点 24 未返回唯一的正式视频。");
    const owner = mediaTaskService.get(taskId)?.ownerUserId;
    const asset = owner && await registerMedia(owner, { url: videos[0], filename: path.basename(videos[0]) }, "video/mp4", { source: "generated" });
    updateWorkflowTask(taskId, { status: "success", progress: 100, message: "视频放大完成。", videos, asset_id: asset?.id,
      tool_metadata: { workflowVersion: videoSr.VERSION, promptId, scale: payload.scale,
        sourceAssetId: payload.source_asset_id, sourceNodeId: payload.source_node_id, source, output, audioPreserved: output.audio.length > 0 },
    });
  }

  async function prepareKandinskyWorkflow(comfyUrl) {
    const file = workflowFiles.kandinskySr;
    if (!file || !fs.existsSync(file)) throw new Error("开发宿主缺少 KandinskySR 2.0 高清模板。");
    // 读取并解析成该次任务独有的副本，工作流原件保留对比预览节点。
    const workflow = JSON.parse(fs.readFileSync(file, "utf8"));
    for (const [id, type] of Object.entries(KANDINSKY_NODES)) {
      if (workflow[id]?.class_type !== type || !workflow[id].inputs) throw new Error(`高清模板缺少节点 ${id}（${type}）。`);
    }
    if (workflow["103"]?.class_type === "Image Comparer (rgthree)") delete workflow["103"];
    let info;
    try {
      info = await comfyClient.fetchObjectInfo(comfyUrl);
    } catch {
      throw new Error("无法读取 ComfyUI 节点列表，请检查当前服务连接。");
    }
    const missing = [...new Set(Object.values(workflow).map(node => node.class_type))].filter(type => !Object.hasOwn(info, type));
    if (missing.length) throw new Error(`ComfyUI 缺少高清工作流节点：${missing.join("、")}。`);
    const hasOption = (type, key, value) => {
      const field = info[type].input?.required?.[key] || info[type].input?.optional?.[key];
      const choices = Array.isArray(field?.[0]) ? field[0] : Array.isArray(field?.options) ? field.options : field?.[1]?.options;
      return Array.isArray(choices) && choices.includes(value);
    };
    const model = workflow["2"].inputs.model, vae = workflow["3"].inputs.vae_name;
    if (!hasOption(KANDINSKY_NODES["2"], "model", model)) throw new Error(`ComfyUI 缺少高清模型：${model}。`);
    if (!hasOption(KANDINSKY_NODES["3"], "vae_name", vae)) throw new Error(`ComfyUI 缺少高清 VAE：${vae}。`);
    if (!KANDINSKY_SCALES.every(scale => hasOption(KANDINSKY_NODES["5"], "scale", scale))
      || !hasOption(KANDINSKY_NODES["5"], "kernels", workflow["5"].inputs.kernels)) {
      throw new Error("当前 KandinskySR 节点版本不支持所需放大倍率或 exact 内核。");
    }
    return workflow;
  }

  async function runKandinskyTask(taskId, payload) {
    const scale = payload.scale ?? "4x";
    if (!KANDINSKY_SCALES.includes(scale)) throw new Error("高清放大倍率仅支持 2x 或 4x。");
    const comfyUrl = comfyClient.normalizeUrl();
    updateWorkflowTask(taskId, { status: "running", progress: 10, message: "正在检查 KandinskySR 2.0 工作流..." });
    const workflow = await prepareKandinskyWorkflow(comfyUrl);
    updateWorkflowTask(taskId, { progress: 20, message: "正在上传原图到 ComfyUI..." });
    const token = makeUploadToken(taskId);
    const uploaded = await comfyClient.uploadDataUrl(comfyUrl, payload.image, makeUploadFilename(payload.name || "kandinsky_input.png", token));
    const outputPrefix = `kandinsky_sr_${token}`;
    workflow["4"].inputs.image = uploaded.subfolder ? `${uploaded.subfolder}/${uploaded.name}` : uploaded.name;
    workflow["5"].inputs.scale = scale;
    workflow["6"].inputs.filename_prefix = outputPrefix;
    const promptId = await comfyClient.submitPrompt(comfyUrl, workflow);
    updateWorkflowTask(taskId, { progress: 35, message: "ComfyUI 已接收高清任务，正在排队或运行...",
      workflow_type: "kandinsky-sr", prompt_id: promptId, scale, input: workflow["4"].inputs.image });
    const history = await comfyClient.waitForHistory(comfyUrl, promptId, status => updateWorkflowTask(taskId, status));
    updateWorkflowTask(taskId, { progress: 94, message: "正在保存高清图片..." });
    const images = await saveTaskImages(taskId, comfyUrl, history, outputPrefix + "_", ["6"],
      { strictPreferred: true, filenamePrefix: outputPrefix });
    if (!images.length) throw new Error("KandinskySR 任务已完成，保存节点没有返回图片。");
    updateWorkflowTask(taskId, { status: "success", progress: 100, message: "高清完成。", images, comfy: comfyUrl });
  }

  // ComfyUI 抠图：优先用 workflows/background-removal.json（用户自备工作流），
  // 没有就按目标 ComfyUI 实际安装的抠图节点自动拼一个，最后保存带透明通道的 PNG。
  async function runComfyBackgroundRemovalTask(taskId, payload) {
    updateWorkflowTask(taskId, { status: "running", progress: 10, message: "正在上传图片到 ComfyUI..." });
    const comfyUrl = comfyClient.normalizeUrl(payload.comfy_url);
    const uploaded = await comfyClient.uploadDataUrl(comfyUrl, payload.image, payload.name || "cutout_input.png");
    const outputPrefix = `aios_cutout_${now()}`;

    updateWorkflowTask(taskId, { progress: 22, message: "正在准备 ComfyUI 抠图工作流..." });
    let workflow;
    let removalNode = "";
    let hasAlpha = true;
    if (fs.existsSync(workflowFiles.removeBackground)) {
      workflow = JSON.parse(fs.readFileSync(workflowFiles.removeBackground, "utf8"));
      const inputNode = Object.entries(workflow).find(([, node]) => node?.class_type === "LoadImage");
      if (!inputNode) throw new Error("背景移除工作流缺少 LoadImage 节点。");
      inputNode[1].inputs.image = uploaded.name;
      const saveNode = Object.entries(workflow).find(([, node]) => node?.class_type === "SaveImage");
      if (saveNode?.inputs) saveNode[1].inputs.filename_prefix = outputPrefix;
      removalNode = Object.values(workflow)
        .map((node) => String(node?.class_type || ""))
        .find((type) => /remove.?background|rembg|remove.?bg|birefnet|rmbg|matting/i.test(type)) || "自定义工作流";
    } else {
      const objectInfo = await comfyClient.fetchObjectInfo(comfyUrl);
      const built = comfyBackgroundRemoval.buildBackgroundRemovalWorkflow(objectInfo, { imageName: uploaded.name, outputPrefix });
      workflow = built.workflow;
      removalNode = built.nodeClass;
      hasAlpha = built.hasAlpha;
    }

    updateWorkflowTask(taskId, { progress: 30, message: "正在提交 ComfyUI 抠图队列..." });
    const promptId = await comfyClient.submitPrompt(comfyUrl, workflow);
    updateWorkflowTask(taskId, {
      progress: 38,
      message: "ComfyUI 已接收抠图任务，正在处理...",
      prompt_id: promptId,
      input: uploaded.name,
      removal_node: removalNode,
    });

    const history = await comfyClient.waitForHistory(comfyUrl, promptId, (status) => updateWorkflowTask(taskId, status));
    updateWorkflowTask(taskId, { progress: 94, message: "ComfyUI 已完成，正在保存透明图片..." });
    const images = await saveTaskImages(taskId, comfyUrl, history, `cutout_${now()}_`, [], { filenamePrefix: outputPrefix });
    if (!images.length) throw new Error("ComfyUI 抠图完成，但没有找到输出图片。");

    updateWorkflowTask(taskId, {
      status: "success",
      progress: 100,
      message: hasAlpha ? "抠图完成。" : "抠图完成（当前节点只输出图像，未附带透明通道）。",
      images,
      comfy: comfyUrl,
      removal_node: removalNode,
      has_alpha: hasAlpha,
    });
  }

  async function runFlux2KleinEditTask(taskId, payload) {
    updateWorkflowTask(taskId, { status: "running", progress: 10, message: "正在上传图片到 ComfyUI..." });
    const comfyUrl = comfyClient.normalizeUrl(payload.comfy_url);
    const uploadToken = makeUploadToken(taskId);
    const uploaded = await comfyClient.uploadDataUrl(comfyUrl, payload.image, makeUploadFilename(payload.name || "flux2_klein_input.png", uploadToken));
    const uploadedMask = payload.mask_image
      ? await comfyClient.uploadDataUrl(comfyUrl, payload.mask_image, makeUploadFilename(payload.mask_name || "flux2_klein_mask.png", `${uploadToken}_mask`))
      : null;
    const workflow = JSON.parse(fs.readFileSync(workflowFiles.flux2KleinEdit, "utf8"));
    const seed = Number(payload.seed || crypto.randomInt(1, 2147483647));
    const prompt = String(payload.prompt || "保持主体构图、材质、颜色和位置自然一致，只按提示进行图片编辑。").trim();

    updateWorkflowTask(taskId, { progress: 22, message: "正在准备 Flux2 Klein 图片编辑工作流..." });
    if (!workflow["123"]?.inputs || !workflow["117"]?.inputs || !workflow["165"]?.inputs) {
      throw new Error("Unsupported Flux2 Klein workflow: required nodes 123, 117, or 165 were not found.");
    }

    workflow["123"].inputs.image = uploaded.name;
    if (uploadedMask) {
      workflow["169"] = {
        inputs: { image: uploadedMask.name },
        class_type: "LoadImage",
        _meta: { title: "加载遮罩" },
      };
      if (workflow["167"]?.inputs) workflow["167"].inputs.mask = ["169", 1];
    }
    workflow["117"].inputs.text = prompt;
    setWorkflowSeed(workflow, seed);
    const outputPrefix = `flux2_klein_edit_${now()}`;
    workflow["165"].inputs.filename_prefix = outputPrefix;

    updateWorkflowTask(taskId, { progress: 30, message: "正在提交 Flux2 Klein 队列..." });
    const promptId = await comfyClient.submitPrompt(comfyUrl, workflow);
    updateWorkflowTask(taskId, {
      progress: 38,
      message: "ComfyUI 已接收 Flux2 Klein 任务，正在处理...",
      prompt_id: promptId,
      seed,
      input: uploaded.name,
    });

    const history = await comfyClient.waitForHistory(comfyUrl, promptId, (status) => updateWorkflowTask(taskId, {
      ...status,
      message: status.message || "ComfyUI 正在处理 Flux2 Klein 图片编辑...",
    }));
    updateWorkflowTask(taskId, { progress: 94, message: "ComfyUI 已完成，正在保存 Flux2 Klein 结果..." });
    const images = await saveTaskImages(taskId, 
      comfyUrl,
      history,
      `flux2_klein_edit_${now()}_`,
      ["165"],
      { strictPreferred: true, lastOnly: true, filenamePrefix: outputPrefix },
    );
    if (!images.length) throw new Error("ComfyUI completed, but no Flux2 Klein output image was found.");

    updateWorkflowTask(taskId, {
      status: "success",
      progress: 100,
      message: "Flux2 Klein 图片编辑完成。",
      images,
      comfy: comfyUrl,
    });
  }

  function normalizeQwenAngleValue(value, fallback, min, max, decimals = 0) {
    const number = Number(value);
    if (!Number.isFinite(number)) return fallback;
    const factor = 10 ** decimals;
    const rounded = Math.round(number * factor) / factor;
    return Math.max(min, Math.min(max, rounded));
  }

  function toQwenComfyHorizontalAngle(value) {
    const normalized = normalizeQwenAngleValue(value, 49, -180, 180);
    return ((normalized % 360) + 360) % 360;
  }

  async function runQwenEditAngleTask(taskId, payload) {
    updateWorkflowTask(taskId, { status: "running", progress: 10, message: "正在上传图片到 ComfyUI..." });
    const comfyUrl = comfyClient.normalizeUrl(payload.comfy_url);
    const uploadToken = makeUploadToken(taskId);
    const uploaded = await comfyClient.uploadDataUrl(comfyUrl, payload.image, makeUploadFilename(payload.name || "qwen_angle_input.png", uploadToken));
    const workflow = JSON.parse(fs.readFileSync(workflowFiles.qwenEditAngle, "utf8"));
    const seed = Number(payload.seed || crypto.randomInt(1, 2147483647));
    const horizontalAngle = toQwenComfyHorizontalAngle(payload.horizontal_angle);
    const verticalAngle = normalizeQwenAngleValue(payload.vertical_angle, 0, -30, 60);
    const zoom = normalizeQwenAngleValue(payload.zoom, 5, 0, 10, 1);

    updateWorkflowTask(taskId, { progress: 22, message: "正在准备 Qwen 角度切换工作流..." });
    if (!workflow["173"]?.inputs || !workflow["187"]?.inputs || !workflow["186"]?.inputs) {
      throw new Error("Unsupported Qwen angle workflow: required nodes 173, 187, or 186 were not found.");
    }

    workflow["173"].inputs.image = uploaded.name;
    workflow["187"].inputs.horizontal_angle = horizontalAngle;
    workflow["187"].inputs.vertical_angle = verticalAngle;
    workflow["187"].inputs.zoom = zoom;
    workflow["187"].inputs.default_prompts = false;
    workflow["187"].inputs.camera_view = false;
    setWorkflowSeed(workflow, seed);
    const outputPrefix = `qwen_edit_angle_${now()}`;
    workflow["186"].inputs.filename_prefix = outputPrefix;

    updateWorkflowTask(taskId, { progress: 30, message: "正在提交 Qwen 角度切换队列..." });
    const promptId = await comfyClient.submitPrompt(comfyUrl, workflow);
    updateWorkflowTask(taskId, {
      progress: 38,
      message: "ComfyUI 已接收 Qwen 角度切换任务，正在处理...",
      prompt_id: promptId,
      seed,
      input: uploaded.name,
      horizontal_angle: horizontalAngle,
      vertical_angle: verticalAngle,
      zoom,
    });

    const history = await comfyClient.waitForHistory(comfyUrl, promptId, (status) => updateWorkflowTask(taskId, {
      ...status,
      message: status.message || "ComfyUI 正在处理 Qwen 角度切换...",
    }));
    updateWorkflowTask(taskId, { progress: 94, message: "ComfyUI 已完成，正在保存 Qwen 结果..." });
    const images = await saveTaskImages(taskId, 
      comfyUrl,
      history,
      `qwen_edit_angle_${now()}_`,
      ["186"],
      { strictPreferred: true, lastOnly: true, filenamePrefix: outputPrefix },
    );
    if (!images.length) throw new Error("ComfyUI completed, but no Qwen angle output image was found.");

    updateWorkflowTask(taskId, {
      status: "success",
      progress: 100,
      message: "Qwen 角度切换完成。",
      images,
      comfy: comfyUrl,
    });
  }

  function setWorkflowSeed(workflow, seed) {
    for (const node of Object.values(workflow || {})) {
      if (!node?.inputs) continue;
      if (Object.prototype.hasOwnProperty.call(node.inputs, "seed")) {
        node.inputs.seed = seed;
      }
      if (Object.prototype.hasOwnProperty.call(node.inputs, "noise_seed")) {
        node.inputs.noise_seed = seed;
      }
    }
  }

  function makeUploadToken(taskId) {
    const taskPart = String(taskId || crypto.randomUUID()).replace(/[^a-zA-Z0-9_-]+/g, "").slice(0, 8);
    return `${now()}_${taskPart}_${crypto.randomBytes(3).toString("hex")}`;
  }

  function makeUploadFilename(filename, token) {
    const value = String(filename || "image.png");
    const extension = path.extname(value) || ".png";
    const base = path.basename(value, extension).replace(/[\/:*?"<>|]+/g, "-") || "image";
    return `${base}_${token}${extension}`;
  }

  async function runShoeSwapTask(taskId, payload) {
    updateWorkflowTask(taskId, { status: "running", progress: 10, message: "正在上传人物图和鞋子图到 ComfyUI..." });
    const comfyUrl = comfyClient.normalizeUrl(payload.comfy_url);
    const person = await comfyClient.uploadDataUrl(comfyUrl, payload.person_image, payload.person_name || "person.png");
    const shoe = await comfyClient.uploadDataUrl(comfyUrl, payload.shoe_image, payload.shoe_name || "shoe.png");
    const workflow = JSON.parse(fs.readFileSync(workflowFiles.shoeSwap, "utf8"));
    const seed = Number(payload.seed || crypto.randomInt(1, 2147483647));
    const imageSize = String(payload.image_size || "2K").toUpperCase();

    updateWorkflowTask(taskId, { progress: 22, message: "正在准备换鞋工作流..." });
    if (!workflow["13"]?.inputs || !workflow["10"]?.inputs || !workflow["3"]?.inputs) {
      throw new Error("Unsupported shoe swap workflow: required nodes 13, 10, or 3 were not found.");
    }

    const shoeSwapRunId = now();
    const shoeSwapCropPrefix = `shoe_swap_crop_${shoeSwapRunId}`;
    const shoeSwapFinalPrefix = `shoe_swap_${shoeSwapRunId}`;

    workflow["13"].inputs.image = person.name;
    workflow["10"].inputs.image = shoe.name;
    workflow["3"].inputs.seed = seed;
    workflow["3"].inputs.model = payload.model || "gemini-3.1-flash-image";
    workflow["3"].inputs.image_size = imageSize;
    workflow["3"].inputs.apikey = shoeSwapApiKey;
    if (workflow["4"]?.inputs) workflow["4"].inputs.prompt = payload.prompt || shoeSwapPrompt;
    if (workflow["7"]?.inputs) workflow["7"].inputs.filename_prefix = shoeSwapCropPrefix;
    if (workflow["14"]?.inputs) workflow["14"].inputs.filename_prefix = shoeSwapFinalPrefix;

    updateWorkflowTask(taskId, { progress: 30, message: "正在提交 ComfyUI 换鞋队列..." });
    const promptId = await comfyClient.submitPrompt(comfyUrl, workflow);
    updateWorkflowTask(taskId, {
      progress: 38,
      message: "ComfyUI 已接收换鞋任务，正在处理...",
      prompt_id: promptId,
      seed,
      image_size: imageSize,
      input: person.name,
      shoe: shoe.name,
    });

    const history = await comfyClient.waitForHistory(comfyUrl, promptId, (status) => updateWorkflowTask(taskId, {
      ...status,
      message: status.message || "ComfyUI 正在处理换鞋，可能需要几分钟...",
    }));
    updateWorkflowTask(taskId, { progress: 94, message: "ComfyUI 已完成，正在保存换鞋结果..." });
    let images = await saveTaskImages(taskId, 
      comfyUrl,
      history,
      `shoe_swap_${now()}_`,
      ["14"],
      { strictPreferred: true, lastOnly: true, filenamePrefix: shoeSwapFinalPrefix },
    );
    let usedFallbackOutput = false;
    if (!images.length) {
      updateWorkflowTask(taskId, { progress: 96, message: "Final stitch node had no output; saving Gemini raw shoe-swap result..." });
      images = await saveTaskImages(taskId, 
        comfyUrl,
        history,
        `shoe_swap_raw_${now()}_`,
        ["7"],
        { strictPreferred: true, lastOnly: true, filenamePrefix: shoeSwapCropPrefix },
      );
      usedFallbackOutput = !!images.length;
    }
    if (!images.length) {
      const outputIds = Object.keys(history.outputs || {}).join(", ") || "none";
      throw new Error(`ComfyUI completed, but no shoe swap output image was found. Checked final node 14 and fallback node 7. History outputs: ${outputIds}.`);
    }

    updateWorkflowTask(taskId, {
      status: "success",
      progress: 100,
      message: "换鞋完成。",
      images,
      fallback_output: usedFallbackOutput,
      comfy: comfyUrl,
    });
  }

  function freezeOutpaintGeometry(payload) {
    const input = payload?.geometry || {};
    const binary = Buffer.isBuffer(payload.image);
    const prefix = !binary && String(payload.image || "").match(/^data:image\/png;base64,([A-Za-z0-9+/]{36})/i)?.[1];
    const header = binary ? payload.image : prefix ? Buffer.from(prefix, "base64") : Buffer.alloc(0);
    if (header.length < 26 || header.toString("hex", 0, 8) !== "89504e470d0a1a0a"
      || header.toString("ascii", 12, 16) !== "IHDR" || header[25] !== 6) {
      throw new Error("扩图快照必须为带透明遮罩的 PNG，请重新打开扩图工具后提交。");
    }
    const dimensions = { width: header.readUInt32BE(16), height: header.readUInt32BE(20) };
    const padding = input.padding || {
      left: payload?.left || 0,
      top: payload?.top || 0,
      right: payload?.right || 0,
      bottom: payload?.bottom || 0,
    };
    const outputWidth = Math.round(Number(input.outputWidth || payload?.outputWidth || dimensions?.width));
    const outputHeight = Math.round(Number(input.outputHeight || payload?.outputHeight || dimensions?.height));
    const values = [outputWidth, outputHeight, padding.left, padding.top, padding.right, padding.bottom];
    if (!values.every(value => Number.isFinite(Number(value))) || outputWidth < 1 || outputHeight < 1
      || Object.values(padding).some(value => Number(value) < 0)) {
      throw new Error("扩图尺寸或外扩遮罩无效，请复位后重试。");
    }
    const geometry = Object.freeze({
      sourceWidth: Math.round(Number(input.sourceWidth || outputWidth - Number(padding.left) - Number(padding.right))),
      sourceHeight: Math.round(Number(input.sourceHeight || outputHeight - Number(padding.top) - Number(padding.bottom))),
      outputWidth,
      outputHeight,
      imageX: Number(input.imageX ?? padding.left),
      imageY: Number(input.imageY ?? padding.top),
      rotation: Number(input.rotation) || 0,
      ratio: input.ratio || null,
      ...(input.sourceAssetId ? { sourceAssetId: String(input.sourceAssetId) } : {}),
      ...(input.sourceNodeId ? { sourceNodeId: String(input.sourceNodeId) } : {}),
      mask: "rgba-alpha",
      workflowVersion: QWEN_OUTPAINT_VERSION,
      padding: Object.freeze({
        left: Math.round(Number(padding.left)),
        top: Math.round(Number(padding.top)),
        right: Math.round(Number(padding.right)),
        bottom: Math.round(Number(padding.bottom)),
      }),
    });
    if (![geometry.sourceWidth, geometry.sourceHeight, geometry.imageX, geometry.imageY, geometry.rotation].every(Number.isFinite)
      || geometry.sourceWidth < 1 || geometry.sourceHeight < 1) {
      throw new Error("原图尺寸与扩图边界不匹配，请重新打开扩图工具。");
    }
    if (4 * (geometry.sourceWidth * geometry.sourceHeight + outputWidth * outputHeight) > OUTPAINT_RASTER_BYTES
      || 4 * outputWidth * outputHeight > OUTPAINT_OUTPUT_BYTES) {
      throw new Error("原图和目标画布超过扩图像素内存预算，请缩小扩图范围后重试。");
    }
    const hasExtension = Object.values(geometry.padding).some(Boolean) || geometry.rotation % 90 !== 0;
    if (!hasExtension) throw new Error("当前没有扩图区域，请调整外框后再提交。");
    if (dimensions.width !== outputWidth || dimensions.height !== outputHeight) {
      throw new Error(`本次扩图快照声明 ${outputWidth} × ${outputHeight}px，但实际遮罩画布为 ${dimensions.width} × ${dimensions.height}px，未提交任务。`);
    }
    const radians = geometry.rotation * Math.PI / 180;
    const rotatedWidth = Math.abs(geometry.sourceWidth * Math.cos(radians)) + Math.abs(geometry.sourceHeight * Math.sin(radians));
    const rotatedHeight = Math.abs(geometry.sourceWidth * Math.sin(radians)) + Math.abs(geometry.sourceHeight * Math.cos(radians));
    const left = geometry.imageX + (geometry.sourceWidth - rotatedWidth) / 2;
    const top = geometry.imageY + (geometry.sourceHeight - rotatedHeight) / 2;
    if (geometry.padding.left + Math.ceil(rotatedWidth - 1e-9) + geometry.padding.right !== outputWidth
      || geometry.padding.top + Math.ceil(rotatedHeight - 1e-9) + geometry.padding.bottom !== outputHeight
      || left < -1e-6 || top < -1e-6 || left + rotatedWidth > outputWidth + 1e-6
      || top + rotatedHeight > outputHeight + 1e-6) {
      throw new Error("扩图遮罩、旋转边界与输出尺寸不一致，请重新打开扩图工具。");
    }
    return geometry;
  }

  function buildQwenOutpaintWorkflow(workflow, uploaded, geometry, payload, seed, outputPrefix) {
    const mapped = JSON.parse(JSON.stringify(workflow));
    const source = mapped["339"];
    const outpaint = mapped["338"];
    if (source?.class_type !== "LoadImageGoohai" || !source.inputs
      || outpaint?.class_type !== "孤海外补画板可视化" || !outpaint.inputs
      || !mapped["356"]?.inputs || !mapped["348"]?.inputs || !mapped["337"]?.inputs
      || !mapped["334"]?.inputs || !mapped["331"]?.inputs) {
      throw new Error("Qwen2.1 Turbo 扩图工作流节点映射无效，未提交任务。");
    }
    // The composed RGBA input already contains all geometry. The core loader
    // exposes 1 - alpha as the fill mask for the existing crop/restore graph.
    mapped["339"] = { class_type: "LoadImage", inputs: { image: uploaded.name } };
    mapped["358"] = { class_type: "EmptyImage", inputs: {
      width: geometry.outputWidth, height: geometry.outputHeight, batch_size: 1, color: 0x808080,
    } };
    mapped["359"] = { class_type: "InvertMask", inputs: { mask: ["339", 1] } };
    mapped["360"] = { class_type: "ImageCompositeMasked", inputs: {
      destination: ["358", 0], source: ["339", 0], mask: ["359", 0], x: 0, y: 0, resize_source: false,
    } };
    // The native board forwards the image and mask at zero padding. The
    // editor's sample layout would extend the already-composed canvas twice.
    outpaint.inputs["图像"] = ["360", 0];
    outpaint.inputs["遮罩"] = ["339", 1];
    outpaint.inputs["单位"] = "像素";
    for (const edge of ["左", "右", "上", "下"]) outpaint.inputs[edge] = 0;
    outpaint.inputs["最大输出长边"] = Math.max(geometry.outputWidth, geometry.outputHeight);
    outpaint.inputs.gh_visual_ratio = "自由比例";
    delete outpaint.inputs.gh_visual_layout;
    mapped["337"].inputs["值"] = 2048;
    delete mapped["337"].inputs.ghs_dom;
    mapped["352"].inputs.value = String(payload.prompt || "");
    mapped["357"].inputs.seed = seed;
    mapped["331"].inputs.filename_prefix = outputPrefix;
    return mapped;
  }

  function checkQwenOutpaintWorkflowCapabilities(workflow, objectInfo) {
    const missing = [];
    const modelInputs = new Set(["unet_name", "lora_name", "clip_name", "vae_name"]);
    for (const node of Object.values(workflow)) {
      const info = objectInfo?.[node.class_type];
      if (!info) {
        missing.push(node.class_type);
        continue;
      }
      const schema = info.input || info.inputs || {};
      const available = { ...schema.required, ...schema.optional, ...schema.hidden };
      for (const name of Object.keys(schema.required || {})) {
        if (!Object.hasOwn(node.inputs, name)) missing.push(`${node.class_type} 缺少必填输入 ${name}`);
      }
      for (const [name, value] of Object.entries(node.inputs)) {
        if (!Object.hasOwn(available, name)) {
          missing.push(`${node.class_type}.${name}`);
          continue;
        }
        const [choices, options] = available[name] || [];
        const installed = Array.isArray(choices) ? choices : options?.options;
        if (modelInputs.has(name) && Array.isArray(installed)) {
          const normalized = String(value).replaceAll("\\", "/");
          const match = installed.find(item => String(item).replaceAll("\\", "/") === normalized);
          if (match) node.inputs[name] = match;
          else missing.push(String(value));
        }
      }
    }
    return [...new Set(missing)];
  }

  function verifyOutpaintGeometryResult(geometry, image) {
    const width = Math.round(Number(image?.width || image?.naturalWidth || 0));
    const height = Math.round(Number(image?.height || image?.naturalHeight || 0));
    const matches = width === geometry.outputWidth && height === geometry.outputHeight;
    return {
      width,
      height,
      expectedWidth: geometry.outputWidth,
      expectedHeight: geometry.outputHeight,
      matches,
    };
  }

  async function runOutpaintTask(taskId, payload) {
    const comfyUrl = comfyClient.normalizeUrl(payload.comfy_url);
    const geometry = freezeOutpaintGeometry(payload);
    const workflowTemplate = JSON.parse(fs.readFileSync(workflowFiles.outpaint, "utf8"));
    const seed = Number(payload.seed || crypto.randomInt(1, 2147483647));
    const outputPrefix = `qwen_turbo_outpaint_${now()}_${taskId}`;
    const workflow = buildQwenOutpaintWorkflow(workflowTemplate, { name: "" }, geometry, payload, seed, outputPrefix);
    let objectInfo;
    try {
      objectInfo = await comfyClient.fetchObjectInfo(comfyUrl);
    } catch (error) {
      throw new Error(`无法读取 ComfyUI 扩图依赖，请检查 ComfyUI 连接。原因：${formatErrorMessage(error)}`);
    }
    const missing = checkQwenOutpaintWorkflowCapabilities(workflow, objectInfo);
    if (missing.length) throw new Error(`当前 ComfyUI 缺少扩图节点或输入：${missing.join("、")}。未上传图片，也未提交任务。`);
    const board = objectInfo[workflow["338"].class_type]?.input?.required;
    const canvas = objectInfo.EmptyImage?.input?.required;
    const bounds = [
      [Math.max(geometry.outputWidth, geometry.outputHeight), board?.["最大输出长边"]?.[1]?.max],
      [geometry.outputWidth, canvas?.width?.[1]?.max],
      [geometry.outputHeight, canvas?.height?.[1]?.max],
    ];
    if (bounds.some(([value, max]) => Number.isFinite(max) && value > max)) {
      throw new Error(`当前 ComfyUI 节点无法处理 ${geometry.outputWidth} × ${geometry.outputHeight}px 构图。未上传图片，也未提交任务。`);
    }
    updateWorkflowTask(taskId, {
      status: "running",
      progress: 8,
      stage: "upload",
      message: "工作流与扩图尺寸已核验，正在上传构图快照…",
      geometry,
      expected_dimensions: { width: geometry.outputWidth, height: geometry.outputHeight },
    });
    let uploaded;
    try {
      const filename = `outpaint_${taskId}.png`;
      uploaded = Buffer.isBuffer(payload.image)
        ? await comfyClient.uploadFile(comfyUrl, { blob: new Blob([payload.image], { type: "image/png" }), filename })
        : await comfyClient.uploadDataUrl(comfyUrl, payload.image, filename);
    } catch (error) {
      throw new Error(`上传扩图素材至 ComfyUI 失败：${formatErrorMessage(error)}`);
    } finally {
      delete payload.image;
    }
    workflow["339"].inputs.image = uploaded.name;
    updateWorkflowTask(taskId, { stage: "submit", progress: 28, message: "正在提交 Qwen2.1 Turbo 扩图工作流…" });
    let promptId;
    try { promptId = await comfyClient.submitPrompt(comfyUrl, workflow); }
    catch (error) { throw new Error(`无法确认 ComfyUI 是否接收扩图任务：${formatErrorMessage(error)}`); }
    updateWorkflowTask(taskId, {
      progress: 38,
      stage: "generation",
      message: "ComfyUI 已接收 Qwen2.1 Turbo 扩图任务，正在处理…",
      prompt_id: promptId,
      seed,
      geometry,
      input: uploaded.name,
    });

    const history = await comfyClient.waitForHistory(comfyUrl, promptId, (status) => updateWorkflowTask(taskId, {
      ...status,
      message: status.message || "ComfyUI 正在处理扩图，可能需要几分钟…",
    }));
    updateWorkflowTask(taskId, { stage: "save", progress: 94, message: "扩图完成，正在保存结果…" });
    const images = await saveTaskImages(taskId, comfyUrl, history, `${outputPrefix}_`, ["331"], { strictPreferred: true, lastOnly: true, filenamePrefix: outputPrefix });
    if (!images.length) throw new Error("Qwen2.1 Turbo 扩图已完成，但没有找到保存节点 331 的输出图片。");
    const firstImage = images[0];
    const actualDimensions = getImageReferenceDimensions(typeof firstImage === "string" ? firstImage : firstImage.url || firstImage.local_url);
    const dimensions = verifyOutpaintGeometryResult(geometry, actualDimensions || {});
    if (!dimensions.matches) {
      const actual = actualDimensions ? `${dimensions.width} × ${dimensions.height}px` : "无法读取";
      throw new Error(`工作流输出尺寸为 ${actual}，预期 ${geometry.outputWidth} × ${geometry.outputHeight}px。请检查节点 336 的裁剪恢复配置。`);
    }

    updateWorkflowTask(taskId, {
      status: "success",
      progress: 100,
      message: "Qwen2.1 Turbo 扩图完成。",
      images,
      comfy: comfyUrl,
      geometry,
      expected_dimensions: { width: geometry.outputWidth, height: geometry.outputHeight },
      actual_dimensions: dimensions,
    });
  }

  function normalizeOutpaintPadding(payload) {
    const amount = Math.max(0, Math.min(2048, Number(payload.amount || 200)));
    const direction = String(payload.direction || "horizontal");
    const custom = {
      left: Number(payload.left || 0),
      top: Number(payload.top || 0),
      right: Number(payload.right || 0),
      bottom: Number(payload.bottom || 0),
    };
    if (direction === "custom") {
      return {
        left: normalizeOutpaintSide(custom.left),
        top: normalizeOutpaintSide(custom.top),
        right: normalizeOutpaintSide(custom.right),
        bottom: normalizeOutpaintSide(custom.bottom),
      };
    }
    const normalizedAmount = normalizeOutpaintSide(amount);
    if (direction === "left") return { left: normalizedAmount, top: 0, right: 0, bottom: 0 };
    if (direction === "right") return { left: 0, top: 0, right: normalizedAmount, bottom: 0 };
    if (direction === "top") return { left: 0, top: normalizedAmount, right: 0, bottom: 0 };
    if (direction === "bottom") return { left: 0, top: 0, right: 0, bottom: normalizedAmount };
    if (direction === "vertical") return { left: 0, top: normalizedAmount, right: 0, bottom: normalizedAmount };
    if (direction === "all") return { left: normalizedAmount, top: normalizedAmount, right: normalizedAmount, bottom: normalizedAmount };
    return { left: normalizedAmount, top: 0, right: normalizedAmount, bottom: 0 };
  }

  function normalizeOutpaintSide(value) {
    const number = Number(value);
    if (!Number.isFinite(number) || number <= 0) return 0;
    return Math.max(0, Math.min(2048, Math.round(number / 16) * 16));
  }

  function replaceWorkflowReference(value, fromNode, fromOutput, toNode, toOutput) {
    if (Array.isArray(value)) {
      if (value.length === 2 && String(value[0]) === String(fromNode) && Number(value[1]) === Number(fromOutput)) {
        value[0] = String(toNode);
        value[1] = Number(toOutput);
        return;
      }
      value.forEach((item) => replaceWorkflowReference(item, fromNode, fromOutput, toNode, toOutput));
      return;
    }
    if (!value || typeof value !== "object") return;
    Object.values(value).forEach((item) => replaceWorkflowReference(item, fromNode, fromOutput, toNode, toOutput));
  }

  function getUpscaleModelFactor(modelName) {
    const match = String(modelName || "").match(/(\d+(?:\.\d+)?)x/i);
    return match ? Number(match[1]) || 1 : 1;
  }

  function ensureTtpFinalResizeNode(workflow, finalLongEdge) {
    if (!workflow["32"]?.inputs || !workflow["33"]?.inputs || !finalLongEdge) return;
    workflow["34"] = {
      inputs: {
        aspect_ratio: "original",
        proportional_width: 1,
        proportional_height: 1,
        fit: "letterbox",
        method: "lanczos",
        round_to_multiple: "8",
        scale_to_side: "longest",
        scale_to_length: Math.max(64, Math.round(finalLongEdge)),
        background_color: "#000000",
        image: ["33", 0],
      },
      class_type: "LayerUtility: ImageScaleByAspectRatio V2",
      _meta: {
        title: "最终按长边收口",
      },
    };
    workflow["32"].inputs.images = ["34", 0];
  }

  return Object.freeze({
    handleUpscale,
    handleUpscaleStatus,
    handleQwenImage21,
    handleQwenImage21Redraw,
    runTask,
    runQwenImage21Task,
    runQwenImage21RedrawTask,
    getWorkflowFile,
    qwenImage21Files,
    applyQwenImage21References,
    applyQwenImage21Seed,
    applyQwenImage21Resolution,
    applyQwenImage21CustomSize,
    QWEN_IMAGE21_REFERENCE_LIMIT,
    normalizeOutpaintPadding,
    freezeOutpaintGeometry,
    buildQwenOutpaintWorkflow,
    checkQwenOutpaintWorkflowCapabilities,
    verifyOutpaintGeometryResult,
    makeUploadToken,
    makeUploadFilename,
    setWorkflowSeed,
  });
}

module.exports = { createComfyWorkflowTaskService };
