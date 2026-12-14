"use strict";

const path = require("node:path");
const { Readable, Transform } = require("node:stream");
const { pipeline } = require("node:stream/promises");

const DEFAULT_PROMPT_TIMEOUT_MS = 60_000;
const DEFAULT_POLL_TIMEOUT_MS = 30_000;
const DEFAULT_UPLOAD_TIMEOUT_MS = 300_000;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 300_000;
const DEFAULT_POLL_INTERVAL_MS = 2_000;
const DEFAULT_MAX_POLLS = 900;

function createComfyUiClient({
  getDefaultUrl,
  fetchImpl,
  imageReferenceToFile,
  outputDir,
  persistGenerated,
  inspectHistory,
  collectVideoOutputs,
  formatErrorMessage,
  promptTimeoutMs = DEFAULT_PROMPT_TIMEOUT_MS,
  pollTimeoutMs = DEFAULT_POLL_TIMEOUT_MS,
  uploadTimeoutMs = DEFAULT_UPLOAD_TIMEOUT_MS,
  downloadTimeoutMs = DEFAULT_DOWNLOAD_TIMEOUT_MS,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  maxPolls = DEFAULT_MAX_POLLS,
  crypto = require("node:crypto"),
  fs = require("node:fs"),
  now = Date.now,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
} = {}) {
  for (const [name, dependency] of Object.entries({
    getDefaultUrl,
    fetchImpl,
    imageReferenceToFile,
    outputDir,
    inspectHistory,
    collectVideoOutputs,
    formatErrorMessage,
  })) {
    if (!dependency) throw new TypeError(`ComfyUI client requires ${name}.`);
  }

  function normalizeUrl(value) {
    const raw = String(value || "").trim();
    if (raw) {
      const withProtocol = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`;
      return new URL(withProtocol).toString().replace(/\/+$/, "");
    }
    const fallback = typeof getDefaultUrl === "function" ? getDefaultUrl() : getDefaultUrl;
    const normalizedFallback = String(fallback || "").trim();
    if (!normalizedFallback) throw new Error("ComfyUI URL is not configured.");
    const fallbackWithProtocol = /^https?:\/\//i.test(normalizedFallback)
      ? normalizedFallback
      : `http://${normalizedFallback}`;
    return new URL(fallbackWithProtocol).toString().replace(/\/+$/, "");
  }

  async function fetchJsonWithTimeout(url, options = {}, timeoutMs = promptTimeoutMs) {
    const controller = new AbortController();
    const timer = setTimeoutFn(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(url, {
        ...options,
        signal: options.signal || controller.signal,
      });
      let jsonError = false;
      const data = await response.json().catch(() => { jsonError = true; return {}; });
      return { response, data, jsonError };
    } finally {
      clearTimeoutFn(timer);
    }
  }

  async function fetchBufferWithTimeout(url, options = {}, timeoutMs = downloadTimeoutMs) {
    const controller = new AbortController();
    const timer = setTimeoutFn(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(url, {
        ...options,
        signal: options.signal || controller.signal,
      });
      const buffer = Buffer.from(await response.arrayBuffer());
      return { response, buffer };
    } finally {
      clearTimeoutFn(timer);
    }
  }

  async function uploadFile(comfyUrl, file) {
    const form = new FormData();
    form.append("image", file.blob, file.filename);
    form.append("overwrite", "true");
    const { response, data } = await fetchJsonWithTimeout(
      `${normalizeUrl(comfyUrl)}/upload/image`,
      { method: "POST", body: form },
      uploadTimeoutMs,
    );
    if (!response.ok) {
      throw new Error(formatErrorMessage(data.error || data.message || `ComfyUI upload failed: ${response.status}`));
    }
    return data;
  }

  async function uploadDataUrl(comfyUrl, dataUrl, filename) {
    const image = await imageReferenceToFile(dataUrl, filename);
    return uploadFile(comfyUrl, image);
  }

  async function fetchObjectInfo(comfyUrl) {
    const { response, data } = await fetchJsonWithTimeout(`${normalizeUrl(comfyUrl)}/object_info`, {}, promptTimeoutMs);
    if (!response.ok) throw new Error(`读取 ComfyUI 节点列表失败：HTTP ${response.status}`);
    if (!data || typeof data !== "object") throw new Error("ComfyUI 节点列表格式不正确。");
    return data;
  }

  async function submitPrompt(comfyUrl, workflow) {
    const { response, data } = await fetchJsonWithTimeout(`${normalizeUrl(comfyUrl)}/prompt`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: workflow, client_id: crypto.randomUUID() }),
    }, promptTimeoutMs);
    if (!response.ok) {
      throw new Error(formatErrorMessage(data.error || data.message || `ComfyUI prompt failed: ${response.status}`));
    }
    if (!data.prompt_id) throw new Error("ComfyUI did not return prompt_id.");
    return data.prompt_id;
  }

  function queueItemHasPrompt(item, promptId) {
    return JSON.stringify(item).includes(promptId);
  }

  async function getQueueStatus(comfyUrl, promptId) {
    try {
      const { response, data } = await fetchJsonWithTimeout(`${normalizeUrl(comfyUrl)}/queue`, {}, pollTimeoutMs);
      if (!response.ok) return {};
      const running = data.queue_running || [];
      const pending = data.queue_pending || [];
      if (running.some((item) => queueItemHasPrompt(item, promptId))) {
        return { message: "ComfyUI 正在执行当前任务..." };
      }
      const pendingIndex = pending.findIndex((item) => queueItemHasPrompt(item, promptId));
      if (pendingIndex >= 0) return { message: `ComfyUI 正在排队，前面还有 ${pendingIndex} 个任务...` };
    } catch {
      return {};
    }
    return {};
  }

  async function waitForHistory(comfyUrl, promptId, onStatus = () => {}, { reportProgress = true } = {}) {
    const baseUrl = normalizeUrl(comfyUrl);
    let consecutiveReadFailures = 0;
    for (let index = 0; index < maxPolls; index += 1) {
      let result;
      try {
        result = await fetchJsonWithTimeout(
          `${baseUrl}/history/${encodeURIComponent(promptId)}`,
          {},
          pollTimeoutMs,
        );
        if (!result.response.ok) throw new Error(`HTTP ${result.response.status}`);
        if (result.jsonError || !result.data || typeof result.data !== "object" || Array.isArray(result.data)) {
          const invalid = new Error("响应不是有效的 JSON 对象");
          invalid.code = "invalid_history_json";
          throw invalid;
        }
        consecutiveReadFailures = 0;
      } catch (error) {
        consecutiveReadFailures += 1;
        const reason = error?.name === "AbortError" ? "请求超时"
          : error?.code === "invalid_history_json" ? "响应不是有效的 JSON 对象"
          : /^HTTP \d+$/.test(error?.message || "") ? error.message : "连接中断";
        const message = `读取 ComfyUI 任务历史失败（任务 ${promptId}）：${reason}。`;
        if (consecutiveReadFailures >= 3 || index + 1 === maxPolls) {
          const failure = new Error(`${message}原任务可能仍在运行，请检查 ComfyUI 中的原任务；本次未重新提交生成。`);
          failure.code = "comfy_history_unavailable";
          failure.promptId = promptId;
          throw failure;
        }
        onStatus({ message: `${message}正在重新查询原任务...` });
        await new Promise((resolve) => setTimeoutFn(resolve, pollIntervalMs));
        continue;
      }
      const history = result.data[promptId];
      if (history) {
        const inspection = inspectHistory(history);
        if (inspection.state === "error") throw new Error(inspection.message);
        if (inspection.state === "success") return history;
      }

      const progress = Math.min(92, 35 + Math.round((index / maxPolls) * 55));
      if (index % 3 === 0) {
        const queueStatus = await getQueueStatus(baseUrl, promptId);
        onStatus({
          ...(reportProgress ? { progress } : {}),
          message: queueStatus.message || "ComfyUI 正在处理，可能需要几分钟到十几分钟...",
        });
      } else if (reportProgress) {
        onStatus({ progress });
      }

      await new Promise((resolve) => setTimeoutFn(resolve, pollIntervalMs));
    }
    throw new Error(`等待 ComfyUI 任务 ${promptId} 超时。原任务可能仍在运行，请检查 ComfyUI 中的原任务；本次未重新提交生成。`);
  }

  function extensionFromContentType(contentType = "") {
    const value = String(contentType || "").toLowerCase();
    if (value.includes("jpeg") || value.includes("jpg")) return "jpg";
    if (value.includes("webp")) return "webp";
    if (value.includes("png")) return "png";
    if (value.includes("gif")) return "gif";
    if (value.includes("quicktime")) return "mov";
    if (value.includes("matroska")) return "mkv";
    if (value.includes("webm")) return "webm";
    if (value.includes("audio/mp4")) return "m4a";
    if (value.includes("mp4")) return "mp4";
    if (value.includes("mpeg")) return "mp3";
    if (value.includes("wav")) return "wav";
    if (value.includes("flac")) return "flac";
    if (value.includes("aac")) return "aac";
    if (value.includes("ogg")) return "ogg";
    return "";
  }

  function extensionFromUrl(url) {
    try {
      const ext = path.extname(new URL(String(url || ""), "http://local").pathname).replace(".", "").toLowerCase();
      if (["png", "jpg", "jpeg", "webp", "gif", "mp4", "webm", "mov", "mkv", "wav", "mp3", "m4a", "aac", "flac", "ogg"].includes(ext)) {
        return ext === "jpeg" ? "jpg" : ext;
      }
    } catch {}
    return "";
  }

  function viewUrl(comfyUrl, file) {
    const params = new URLSearchParams({
      filename: file.filename,
      subfolder: file.subfolder || "",
      type: file.type || "output",
    });
    return `${normalizeUrl(comfyUrl)}/view?${params.toString()}`;
  }

  async function saveImage(comfyUrl, image, prefix, options) {
    const signal = AbortSignal.timeout(downloadTimeoutMs);
    const response = await fetchImpl(viewUrl(comfyUrl, image), { signal });
    if (!response.ok) return "";
    const contentType = response.headers.get("content-type") || "image/png";
    const extension = extensionFromContentType(contentType) || extensionFromUrl(image.filename) || "png";
    if (persistGenerated && options.ownerUserId) {
      const saved = await persistGenerated(options.ownerUserId, response.body,
        `${prefix}.${extension}`, contentType, { ...options, signal, origin: "comfy-image" });
      return saved.url;
    }
    const filename = `${prefix}${crypto.randomBytes(4).toString("hex")}.${extension}`;
    fs.writeFileSync(path.join(outputDir, filename), Buffer.from(await response.arrayBuffer()));
    return `/output/${filename}`;
  }

  async function saveHistoryImages(comfyUrl, history, prefix, preferredOutputIds = [], options = {}) {
    const outputImages = [];
    const fallbackImages = [];
    const outputs = history.outputs || {};
    const preferredImages = [];

    for (const id of preferredOutputIds) {
      for (const image of outputs[id]?.images || []) preferredImages.push(image);
    }
    for (const output of Object.values(outputs)) {
      for (const image of output.images || []) {
        if (image.type === "output") outputImages.push(image);
        else fallbackImages.push(image);
      }
    }

    let candidates;
    if (preferredOutputIds.length && options.strictPreferred) {
      candidates = preferredImages;
      if (!candidates.length && options.filenamePrefix) {
        candidates = [...outputImages, ...fallbackImages]
          .filter((image) => String(image.filename || "").startsWith(options.filenamePrefix));
      }
    } else {
      candidates = preferredImages.length ? preferredImages : outputImages.length ? outputImages : fallbackImages;
    }
    if (options.filenamePrefix && !preferredOutputIds.length) {
      candidates = candidates.filter((image) => String(image.filename || "").startsWith(options.filenamePrefix));
    }
    if (options.lastOnly && candidates.length > 1) candidates = candidates.slice(-1);

    const urls = [];
    for (const [index, image] of candidates.entries()) {
      const saved = await saveImage(comfyUrl, image, prefix, { ...options, index });
      if (saved && !urls.includes(saved)) urls.push(saved);
    }
    return urls;
  }

  async function saveHistoryVideos(comfyUrl, history, prefix, preferredOutputIds = [], options = {}) {
    const candidates = collectVideoOutputs(history, preferredOutputIds);
    if (persistGenerated && options.ownerUserId) {
      if (options.stream && candidates.length !== 1) return [];
      const urls = [];
      for (const [index, entry] of candidates.entries()) {
        const signal = AbortSignal.timeout(downloadTimeoutMs);
        const response = await fetchImpl(viewUrl(comfyUrl, entry), { signal });
        if (!response.ok || !response.body) throw new Error(`下载 ComfyUI 视频失败：HTTP ${response.status}。`);
        const contentType = String(response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
        if (contentType && !["video/mp4", "application/mp4", "application/octet-stream", "binary/octet-stream"].includes(contentType)) {
          throw new Error("保存节点未输出 MP4 视频。");
        }
        const saved = await persistGenerated(options.ownerUserId, response.body, `${prefix}.mp4`, "video/mp4", {
          signal, limit: options.maxBytes, index, taskId: options.taskId, origin: "comfy-video",
          validate: async file => {
            const handle = await fs.promises.open(file, "r");
            const header = Buffer.alloc(12);
            try {
              const { bytesRead } = await handle.read(header);
              if (bytesRead < 12 || !["ftyp", "styp"].includes(header.toString("ascii", 4, 8))) {
                throw new Error("保存节点未输出有效 MP4。");
              }
            } finally { await handle.close(); }
            await options.validate?.(file);
          },
        });
        urls.push(saved.url);
      }
      return urls;
    }
    if (options.stream) {
      if (candidates.length !== 1) return [];
      const entry = candidates[0];
      const filename = `${prefix}${crypto.randomBytes(4).toString("hex")}.mp4`;
      const destination = path.join(outputDir, filename);
      const temporary = `${destination}.part`;
      const signal = AbortSignal.timeout(downloadTimeoutMs);
      let header = Buffer.alloc(0);
      let bytes = 0;
      try {
        const response = await fetchImpl(viewUrl(comfyUrl, entry), { signal });
        if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
        await pipeline(Readable.fromWeb(response.body), new Transform({
          transform(chunk, _encoding, done) {
            bytes += chunk.length;
            if (bytes > options.maxBytes) return done(new Error("视频输出超过宿主媒体大小限制"));
            if (header.length < 12) header = Buffer.concat([header, chunk.subarray(0, 12 - header.length)]);
            done(null, chunk);
          },
        }), fs.createWriteStream(temporary, { flags: "wx" }), { signal });
        if (header.length < 12 || !["ftyp", "styp"].includes(header.toString("ascii", 4, 8))) {
          throw new Error("保存节点未输出有效 MP4");
        }
        await options.validate?.(temporary);
        await fs.promises.rename(temporary, destination);
        return [`/output/${filename}`];
      } catch (error) {
        await fs.promises.rm(temporary, { force: true }).catch(() => {});
        throw new Error(`保存 ComfyUI 原任务视频失败：${error.message || "连接中断"}。`, { cause: error });
      }
    }
    const downloaded = [];
    for (const video of candidates) {
      const label = path.basename(String(video.filename || "视频"));
      let result;
      try {
        result = await fetchBufferWithTimeout(viewUrl(comfyUrl, video), {}, downloadTimeoutMs);
      } catch (error) {
        throw new Error(`下载 ComfyUI 视频 ${label} 失败：${error?.name === "AbortError" ? "请求超时" : "连接中断"}。原视频仍在 ComfyUI，请勿重复生成。`);
      }
      const { response, buffer } = result;
      if (!response.ok) throw new Error(`下载 ComfyUI 视频 ${label} 失败：HTTP ${response.status}。原视频仍在 ComfyUI，请检查文件。`);
      const contentType = String(response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
      if (contentType && !["video/mp4", "application/mp4", "application/octet-stream", "binary/octet-stream"].includes(contentType)) {
        throw new Error(`下载 ComfyUI 视频 ${label} 失败：响应类型 ${contentType} 不是 MP4 视频。`);
      }
      if (!buffer.length) throw new Error(`下载 ComfyUI 视频 ${label} 失败：文件内容为空。`);
      // SaveVideo 返回 ISO BMFF MP4；拒绝 200 错误页或损坏数据被保存成可见结果。
      if (buffer.length < 12 || !["ftyp", "styp"].includes(buffer.toString("ascii", 4, 8))) {
        throw new Error(`下载 ComfyUI 视频 ${label} 失败：文件不是有效的 MP4 数据。`);
      }
      downloaded.push(buffer);
    }
    const urls = [];
    for (const buffer of downloaded) {
      const filename = `${prefix}${crypto.randomBytes(4).toString("hex")}.mp4`;
      fs.writeFileSync(path.join(outputDir, filename), buffer);
      const url = `/output/${filename}`;
      if (!urls.includes(url)) urls.push(url);
    }
    return urls;
  }

  async function readHistoryImageDimensions(comfyUrl, history, nodeId, inspectDimensions) {
    const image = history?.outputs?.[nodeId]?.images?.[0];
    if (!image?.filename) return null;
    const { response, buffer } = await fetchBufferWithTimeout(viewUrl(comfyUrl, image));
    if (!response.ok) throw new Error("无法读取 ComfyUI 局部采样图的尺寸。");
    return inspectDimensions(buffer);
  }

  async function downloadHistoryAudio(comfyUrl, history, preferredOutputIds = []) {
    const outputs = history?.outputs || {};
    const candidates = [];
    for (const id of preferredOutputIds) {
      const audio = outputs[id]?.audio;
      if (Array.isArray(audio)) candidates.push(...audio);
      else if (audio && typeof audio === "object") candidates.push(audio);
    }
    const file = candidates.find(item => item && typeof item.filename === "string" && item.filename.trim());
    if (!file) throw new Error("ComfyUI 音频任务已完成，但指定的音频保存节点没有输出文件。");
    let result;
    try {
      result = await fetchBufferWithTimeout(viewUrl(comfyUrl, file), {}, downloadTimeoutMs);
    } catch (error) {
      throw new Error(`下载 ComfyUI 音频 ${path.basename(file.filename)} 失败：${error?.name === "AbortError" ? "请求超时" : "连接中断"}。原音频仍在 ComfyUI，请勿重复生成。`);
    }
    if (!result.response.ok) throw new Error(`下载 ComfyUI 音频 ${path.basename(file.filename)} 失败：HTTP ${result.response.status}。原音频仍在 ComfyUI，请检查文件。`);
    const data = result.buffer;
    if (!data.length || data.length > 24 * 1024 * 1024) throw new Error("ComfyUI 音频输出为空或超过 24 MB，请检查工作流设置。");
    const detected = String(result.response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    const extension = extensionFromContentType(detected) || extensionFromUrl(file.filename);
    const contentTypes = { mp3: "audio/mpeg", wav: "audio/wav", flac: "audio/flac", aac: "audio/aac", ogg: "audio/ogg", opus: "audio/opus", m4a: "audio/mp4", webm: "audio/webm" };
    const contentType = detected.startsWith("audio/") ? detected : contentTypes[extension] || "";
    if (!contentType) throw new Error("ComfyUI 音频输出格式不受支持，请使用 MP3、WAV、FLAC、AAC 或 OGG。");
    return { data, contentType };
  }

  return Object.freeze({
    normalizeUrl,
    uploadFile,
    uploadDataUrl,
    fetchObjectInfo,
    submitPrompt,
    waitForHistory,
    saveHistoryImages,
    saveHistoryVideos,
    readHistoryImageDimensions,
    downloadHistoryAudio,
  });
}

module.exports = { createComfyUiClient };
