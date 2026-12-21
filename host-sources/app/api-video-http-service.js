"use strict";

const defaultCrypto = require("node:crypto");

function isPublicRemoteReference(url) {
  const value = String(url || "").trim();
  if (/^asset:\/\//i.test(value)) return true;
  if (!/^https?:\/\//i.test(value)) return false;
  try {
    const host = new URL(value).hostname.toLowerCase();
    return host !== "localhost" && host !== "127.0.0.1" && host !== "::1" && host !== "0.0.0.0";
  } catch {
    return false;
  }
}

function createApiVideoHttpService({
  mediaTaskService,
  mediaProviderBridge,
  taskService,
  readJson,
  sendJson,
  getPublicProviderModelCatalog,
  findPublicProviderCatalogModel,
  imageReferenceToFile,
  mediaReferenceToFile,
  cleanupTasks,
  isVideoMediaUrl,
  saveRemoteVideo,
  registerVideoOutput,
  syncVideoJobResource,
  providerExecutionHttpStatus,
  formatErrorMessage,
  crypto = defaultCrypto,
  now = Date.now,
} = {}) {
  for (const [name, dependency] of Object.entries({
    mediaTaskService,
    mediaProviderBridge,
    taskService,
    readJson,
    sendJson,
    getPublicProviderModelCatalog,
    findPublicProviderCatalogModel,
    imageReferenceToFile,
    cleanupTasks,
    isVideoMediaUrl,
    saveRemoteVideo,
    registerVideoOutput,
    providerExecutionHttpStatus,
    formatErrorMessage,
  })) {
    if (!dependency) throw new TypeError(`API video HTTP service requires ${name}.`);
  }

  function isAcceptedVideoDownloadUrl(url) {
    const value = String(url || "").trim();
    if (!value) return false;
    if (isVideoMediaUrl(value)) return true;
    return /^https?:\/\//i.test(value)
      && (/\/content(?:$|\?)/i.test(value) || !/\.(?:png|jpe?g|webp|gif|bmp|svg|html|json)(?:$|\?)/i.test(value));
  }

  async function prepareImageReference(ref, index, isJimeng) {
    const rawUrl = String(ref?.url || "").trim();
    const role = String(ref?.role || "").trim().toLowerCase();
    const name = String(ref?.name || `reference_${index + 1}.png`).trim();
    if (!isJimeng && isPublicRemoteReference(rawUrl)) {
      return { url: rawUrl, sourceUrl: rawUrl, role, name, local: false };
    }
    const file = await imageReferenceToFile(rawUrl, name);
    const bytes = Buffer.from(await file.blob.arrayBuffer());
    const dataUrl = `data:${file.blob.type || "image/png"};base64,${bytes.toString("base64")}`;
    if (isJimeng) return dataUrl;
    return {
      url: dataUrl,
      dataUrl,
      blob: file.blob,
      filename: file.filename || name,
      sourceUrl: rawUrl,
      role,
      name,
      local: true,
    };
  }

  async function prepareBinaryMediaReference(ref, index, kind) {
    const rawUrl = String(ref?.url || "").trim();
    const defaultExt = kind === "audio" ? "mp3" : "mp4";
    const name = String(ref?.name || `reference_${kind}_${index + 1}.${defaultExt}`).trim();
    if (isPublicRemoteReference(rawUrl)) {
      return { url: rawUrl, sourceUrl: rawUrl, name, local: false };
    }
    if (typeof mediaReferenceToFile !== "function") {
      throw new Error(`当前服务不支持读取本地参考${kind === "audio" ? "音频" : "视频"}文件。`);
    }
    const file = await mediaReferenceToFile(rawUrl, name, kind);
    return {
      url: rawUrl,
      blob: file.blob,
      filename: file.filename || name,
      sourceUrl: rawUrl,
      name,
      local: true,
    };
  }

  async function handleSubmit(req, res) {
    try {
      const payload = await readJson(req);
      const catalog = getPublicProviderModelCatalog("video.generate");
      const requestedModel = String(payload.modelId || payload.model_id || payload.model || "").trim();
      const catalogModel = findPublicProviderCatalogModel(
        catalog.models,
        requestedModel,
        String(payload.providerId || payload.provider_id || "").trim(),
      );
      if (!catalog.models.length) {
        sendJson(res, 400, {
          error: "还没有可用的视频模型，请先在 API 设置里添加支持视频的接入（例如 APIMart、api.seedance.nz 或即梦 CLI）。",
          code: "NO_VIDEO_MODEL",
        });
        return;
      }
      const preferredProviderId = String(
        payload.providerId || payload.provider_id || catalogModel?.providerId || "",
      ).trim();
      const preferredModelId = String(catalogModel?.modelId || requestedModel || "").trim();
      const isJimeng = String(catalogModel?.providerProtocol || "").trim().toLowerCase() === "cli:jimeng";
      const refLimits = catalogModel?.videoParameters?.references || {
        maxImages: isJimeng ? 1 : 30,
        maxVideos: isJimeng ? 0 : 10,
        maxAudios: isJimeng ? 0 : 10,
      };
      const imageRefs = (Array.isArray(payload.reference_images) ? payload.reference_images : [])
        .filter((ref) => ref && String(ref.url || "").trim());
      const videoRefs = (Array.isArray(payload.reference_videos) ? payload.reference_videos : [])
        .filter((ref) => ref && String(ref.url || "").trim());
      const audioRefs = (Array.isArray(payload.reference_audios) ? payload.reference_audios : [])
        .filter((ref) => ref && String(ref.url || "").trim());
      const prompt = String(payload.prompt || "").trim();
      const canOmitPrompt = !isJimeng && imageRefs.length > 0 && !videoRefs.length && !audioRefs.length;
      if (!prompt && !canOmitPrompt) {
        sendJson(res, 400, { error: "请先输入视频描述。" });
        return;
      }

      const maxImages = Math.max(0, Number(refLimits.maxImages ?? 1));
      const maxVideos = Math.max(0, Number(refLimits.maxVideos ?? 0));
      const maxAudios = Math.max(0, Number(refLimits.maxAudios ?? 0));
      if (imageRefs.length > maxImages) {
        sendJson(res, 400, { error: `当前视频模型最多支持 ${maxImages} 张参考图片，当前已传入 ${imageRefs.length} 张。` });
        return;
      }
      if (videoRefs.length > maxVideos) {
        sendJson(res, 400, { error: maxVideos ? `当前视频模型最多支持 ${maxVideos} 个参考视频。` : "当前视频模型不支持参考视频输入。" });
        return;
      }
      if (audioRefs.length > maxAudios) {
        sendJson(res, 400, { error: maxAudios ? `当前视频模型最多支持 ${maxAudios} 段参考音频。` : "当前视频模型不支持参考音频输入。" });
        return;
      }

      const inputImages = await Promise.all(imageRefs.slice(0, maxImages).map((ref, index) => prepareImageReference(ref, index, isJimeng)));
      const inputVideos = await Promise.all(videoRefs.slice(0, maxVideos).map((ref, index) => prepareBinaryMediaReference(ref, index, "video")));
      const inputAudios = await Promise.all(audioRefs.slice(0, maxAudios).map((ref, index) => prepareBinaryMediaReference(ref, index, "audio")));

      const duration = payload.duration === undefined
        || payload.duration === null
        || String(payload.duration).trim() === ""
        ? undefined
        : Number(payload.duration);
      const seed = payload.seed === undefined
        || payload.seed === null
        || String(payload.seed).trim() === ""
        ? undefined
        : Number(payload.seed);
      const extraParams = {};
      if (typeof payload.generate_audio === "boolean") extraParams.generate_audio = payload.generate_audio;
      if (typeof payload.return_last_frame === "boolean") extraParams.return_last_frame = payload.return_last_frame;
      if (typeof payload.watermark === "boolean") extraParams.watermark = payload.watermark;
      if (typeof payload.web_search === "boolean") extraParams.web_search = payload.web_search;
      if (typeof payload.auto_route_suffix === "boolean") extraParams.auto_route_suffix = payload.auto_route_suffix;
      if (payload.output_format) extraParams.output_format = String(payload.output_format).trim().toLowerCase();
      if (payload.omni_reference_task_type) extraParams.omni_reference_task_type = String(payload.omni_reference_task_type).trim().toLowerCase();
      if (payload.reference_mode) extraParams.reference_mode = String(payload.reference_mode).trim().toLowerCase();
      if (seed !== undefined && Number.isInteger(seed)) extraParams.seed = seed;

      const boardId = String(payload.boardId || payload.board_id || "").trim();
      const nodeId = String(payload.nodeId || payload.node_id || "").trim();
      let submission = null;
      const result = await mediaProviderBridge.generateVideo({
        prompt,
        providerId: preferredProviderId,
        modelId: preferredModelId,
        size: String(payload.aspect_ratio || payload.size || "").trim(),
        resolution: String(payload.resolution || "").trim(),
        ...(duration === undefined ? {} : { duration }),
        ...extraParams,
        ...(inputImages.length ? { inputImages } : {}),
        ...(inputVideos.length ? { inputVideos } : {}),
        ...(inputAudios.length ? { inputAudios } : {}),
        options: {
          ownerUserId: req.auth.user.id,
          onTaskSubmitted: (task) => { submission = task; },
        },
      });
      const submissionTask = submission;
      if (!submissionTask?.taskId) {
        const directItems = (Array.isArray(result?.data) ? result.data : [])
          .filter((item) => isAcceptedVideoDownloadUrl(item?.url));
        if (!directItems.length) {
          sendJson(res, 502, { error: "视频服务既没有返回任务编号，也没有返回视频文件。" });
          return;
        }
        const videos = [];
        for (const [index, item] of directItems.slice(0, 4).entries()) {
          const saved = await saveRemoteVideo(String(item.url), `api_video_${now()}_`, {
            ownerUserId: req.auth.user.id,
            index,
            ...(item.headers ? { headers: item.headers } : {}),
          });
          if (saved && !videos.includes(saved)) videos.push(saved);
        }
        if (!videos.length) throw new Error("视频已生成，但没有可用的本地文件。");
        for (const url of videos) {
          await registerVideoOutput(req.auth.user.id, url, {
            prompt,
            model: preferredModelId,
            boardId,
            nodeId,
          });
        }
        sendJson(res, 200, { videos, ...(result?.lastFrameUrl ? { last_frame_url: result.lastFrameUrl } : {}) });
        return;
      }
      cleanupTasks();
      const taskId = crypto.randomUUID();
      const createdTask = mediaTaskService.set(taskId, {
        id: taskId,
        type: "api-video",
        status: "running",
        progress: 8,
        message: "任务已提交，正在生成视频...",
        terminalFailure: false,
        boardId,
        nodeId,
        modelId: preferredModelId,
        prompt,
        created_at: now(),
        updated_at: now(),
        images: [],
        videos: [],
        resume: {
          userId: req.auth.user.id,
          prompt,
          providerId: preferredProviderId,
          modelId: preferredModelId,
          boardId,
          nodeId,
          resumeTask: submissionTask,
        },
      });
      if (typeof syncVideoJobResource === "function") {
        await Promise.resolve(syncVideoJobResource(createdTask)).catch(() => {});
      }
      taskService.startPolling(taskId, "任务已提交，正在生成视频...");
      sendJson(res, 202, { task_id: taskId });
    } catch (error) {
      sendJson(res, providerExecutionHttpStatus(error), {
        error: formatErrorMessage(error),
        code: String(error?.code || ""),
      });
    }
  }

  return Object.freeze({ handleSubmit });
}

module.exports = { createApiVideoHttpService };
