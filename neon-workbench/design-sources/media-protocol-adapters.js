"use strict";

const crypto = require("node:crypto");
const { joinProtocolUrl } = require("./provider-protocol-registry");
const { providerHasHost, imageResolution, serializedImages, normalizeImageResultData } = require("./media-image-contract");
const { isQuotaRejection } = require("./provider-response-errors");
const MidjourneyParameterRules = require("./midjourney-parameter-rules");
const ImageResolutionRules = require("./image-resolution-rules");

function mappedImageProtocolKey(mapping) {
  return mapping ? `apimart:${crypto.createHash("sha256").update(JSON.stringify(mapping)).digest("hex").slice(0, 20)}` : "apimart";
}

function providerBaseUrl(provider) {
  return String(provider?.baseUrl || "").trim()
    .replace(/\/+$/, "")
    .replace(/\/v1\/(?:images?\/(?:generations(?:\/[^/]+)?|edits)|videos(?:\/generations|\/[^/]+)?|midjourney\/generations(?:\/(?:edits|blend))?|tasks(?:\/.*)?|api\/(?:generate|result))$/i, "");
}

function providerApiKey(provider) {
  return String(provider?.apiKey || provider?.api_key || "");
}

function modelId(model) {
  return String(model?.id || model?.model || "").trim();
}

function upstreamModelId(model) {
  return String(model?.metadata?.upstreamModel || model?.upstreamModel || modelId(model)).trim();
}

function isMidjourneyModel(model) {
  return MidjourneyParameterRules.isMidjourney(model);
}

// Midjourney hands work to three different endpoints: imagine takes a prompt
// plus optional references, edit takes a prompt plus references, and blend only
// takes references. A node without an explicit operation keeps the historical
// behaviour, which is imagine.
const MIDJOURNEY_ENDPOINTS = Object.freeze({
  imagine: "/v1/midjourney/generations",
  edit: "/v1/midjourney/generations/edits",
  blend: "/v1/midjourney/generations/blend",
});

function midjourneyOperation(params = {}) {
  const requested = String(params.midjourneyOperation || "").trim().toLowerCase();
  if (requested === "edit" || requested === "blend" || requested === "imagine") return requested;
  // Without an explicit operation the legacy image node keeps posting to the
  // imagine endpoint, where references travel as image_urls.
  return "imagine";
}

function midjourneyRequestBody(operation, prompt, params = {}, images = [], model = {}) {
  const size = normalizeApimartSize(params.size);
  // Shared with the browser: typed values are checked before any paid POST;
  // unsupported old options cannot leak through metadata defaults or params.
  const validationValues = operation === "blend"
    ? { ...params, ...Object.fromEntries(["quality", "raw", "stylize", "chaos", "weird", "iw", "seed", "tile", "draft", "hd", "stop", "repeat"].map(key => [key, ""])) }
    : params;
  const extra = MidjourneyParameterRules.payload(model, validationValues, { hasImages: images.length > 0 });
  if (operation === "blend") {
    return {
      size,
      ...(extra.speed !== undefined ? { speed: extra.speed } : {}),
      image_urls: images,
    };
  }
  return {
    prompt,
    size,
    ...extra,
    ...(images.length ? { image_urls: images } : {}),
  };
}

function assertMidjourneyReferences(operation, images) {
  if (operation === "edit" && !images.length) {
    throw Object.assign(new Error("Midjourney 图片编辑至少需要 1 张参考图。"), { code: "UPSTREAM_PROTOCOL", retryable: false });
  }
  if (operation === "blend" && (images.length < 2 || images.length > 4)) {
    throw Object.assign(new Error("Midjourney 多图融合需要 2 到 4 张参考图。"), { code: "UPSTREAM_PROTOCOL", retryable: false });
  }
}

const APIMART_RATIOS = Object.freeze([
  "1:1", "3:2", "2:3", "4:3", "3:4", "5:4", "4:5", "16:9", "9:16",
  "2:1", "1:2", "3:1", "1:3", "21:9", "9:21", "1:4", "4:1", "1:8", "8:1",
]);
const APIB_RATIOS = Object.freeze(["16:9", "1:1", "21:9", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16"]);

function normalizeApimartSize(value, ratios = APIMART_RATIOS, fallback = "1:1") {
  const size = String(value || "").trim().toLowerCase().replace("*", "x");
  if (size === "auto" || size === "adaptive") return "auto";
  if (ratios.includes(size)) return size;
  const pixels = size.match(/^(\d+)\s*[x:]\s*(\d+)$/);
  if (!pixels || Number(pixels[1]) <= 0 || Number(pixels[2]) <= 0) return fallback;
  const ratio = Number(pixels[1]) / Number(pixels[2]);
  return ratios.reduce((best, candidate) => {
    const [width, height] = candidate.split(":").map(Number);
    const [bestWidth, bestHeight] = best.split(":").map(Number);
    return Math.abs(Math.log(ratio / (width / height))) < Math.abs(Math.log(ratio / (bestWidth / bestHeight))) ? candidate : best;
  }, "1:1");
}

function mappedValue(field, input, model, params) {
  let value;
  if (field.from === "model.id") value = upstreamModelId(model);
  else if (field.from === "input.prompt") value = input.prompt;
  else if (field.from === "input.images") value = input.images;
  else value = params[field.from.slice("params.".length)];
  if (value === undefined || value === null || value === "") {
    if (Object.hasOwn(field, "default")) value = field.default;
    else if (field.required) throw Object.assign(new Error(`缺少请求参数 ${field.from}。`), { code: "UPSTREAM_PROTOCOL", retryable: false });
    else return undefined;
  }
  if (field.enum && Object.hasOwn(field.enum, String(value))) value = field.enum[String(value)];
  switch (field.type) {
    case "string": return String(value);
    case "string-array":
      if (!Array.isArray(value) || value.some(item => typeof item !== "string")) throw Object.assign(new Error(`${field.from} 必须是字符串数组。`), { code: "UPSTREAM_PROTOCOL", retryable: false });
      return [...value];
    case "number": value = Number(value); break;
    case "integer": value = Number(value); if (!Number.isSafeInteger(value)) throw Object.assign(new Error(`${field.from} 必须为整数。`), { code: "UPSTREAM_PROTOCOL", retryable: false }); break;
    case "boolean": if (typeof value !== "boolean") throw Object.assign(new Error(`${field.from} 必须为布尔值。`), { code: "UPSTREAM_PROTOCOL", retryable: false }); return value;
    default: throw Object.assign(new Error(`未知映射类型 ${field.type}。`), { code: "UPSTREAM_PROTOCOL", retryable: false });
  }
  if (!Number.isFinite(value)) throw Object.assign(new Error(`${field.from} 必须为有限数字。`), { code: "UPSTREAM_PROTOCOL", retryable: false });
  return value;
}

function setMappedValue(target, path, value) {
  const parts = path.split(".");
  let current = target;
  for (const part of parts.slice(0, -1)) current = current[part] ||= {};
  current[parts.at(-1)] = value;
}

function selectMappedPath(value, selector) {
  let items = [value];
  for (const part of String(selector).replace(/^\$\.?/, "").split(".").filter(Boolean)) {
    const match = part.match(/^([A-Za-z_][A-Za-z0-9_-]*)(?:\[(\*|0|[1-9]\d{0,3})\])?$/);
    if (!match) return undefined;
    const [, key, index] = match;
    items = items.flatMap(item => {
      const next = key ? item?.[key] : item;
      if (index === "*") return Array.isArray(next) ? next : [];
      if (index !== undefined) return Array.isArray(next) && Number(index) < next.length ? [next[Number(index)]] : [];
      return next === undefined ? [] : [next];
    });
  }
  return items.length === 1 ? items[0] : items;
}

function buildMappedImageRequest(mapping, model, input, params) {
  const body = {};
  for (const field of mapping.request) {
    const value = mappedValue(field, input, model, params);
    if (value !== undefined) setMappedValue(body, field.to, value);
  }
  return body;
}

function normalizeApimartResolution(resolution, size) {
  if (/^8k?$/i.test(String(resolution || "").trim())) return "8K";
  const normalized = imageResolution(resolution, size);
  return normalized ? normalized.toUpperCase() : normalized;
}

const APIMART_IMAGE_PARAM_KEYS = Object.freeze([
  "aspect_ratio",
  "image_size",
  "quality",
  "background",
  "output_format",
  "output_compression",
  "moderation",
  "steps",
  "guidance_scale",
  "seed",
  "negative_prompt",
]);

function apimartImageParams(params = {}) {
  const normalized = params && typeof params === "object" && !Array.isArray(params) ? { ...params } : {};
  if (normalized.negativePrompt !== undefined && normalized.negative_prompt === undefined) {
    normalized.negative_prompt = normalized.negativePrompt;
  }
  delete normalized.negativePrompt;
  return Object.fromEntries(Object.entries(normalized).filter(([key, value]) => (
    APIMART_IMAGE_PARAM_KEYS.includes(key) && value !== undefined && value !== null && String(value).trim() !== ""
  )));
}

function errorCodeForStatus(status) {
  return [401, 403].includes(status) ? "UPSTREAM_AUTH"
    : status === 429 ? "UPSTREAM_RATE_LIMIT"
      : status === 408 || status >= 500 ? "UPSTREAM_UNAVAILABLE" : "UPSTREAM_PROTOCOL";
}

function headersFor(provider) {
  const apiKey = providerApiKey(provider);
  return {
    "content-type": "application/json",
    ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
  };
}

async function responseJson(response) {
  const text = await response.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; }
  catch {
    if (isQuotaRejection(response.status, text)) {
      throw Object.assign(new Error("上游接口余额或额度不足。"), {
        code: "UPSTREAM_QUOTA_EXHAUSTED", status: response.status, retryable: false, fallbackAllowed: true,
      });
    }
    throw Object.assign(new Error(response.ok ? "Media provider returned invalid JSON." : `上游服务返回 HTTP ${response.status}`), {
      code: response.ok ? "UPSTREAM_PROTOCOL" : errorCodeForStatus(response.status), status: response.status, retryable: [408, 429].includes(response.status) || response.status >= 500,
    });
  }
  if (isQuotaRejection(response.status, data)) {
    throw Object.assign(new Error(String(data?.error?.message || data?.message || data?.msg || "上游接口余额或额度不足。")), {
      code: "UPSTREAM_QUOTA_EXHAUSTED", status: response.status, retryable: false, fallbackAllowed: true,
    });
  }
  const serviceCode = Number(data?.code || data?.statusCode || 0);
  if (!response.ok || (serviceCode && !(serviceCode >= 200 && serviceCode < 300)) || data?.success === false) {
    const detailText = typeof data?.detail === "string"
      ? data.detail
      : (Array.isArray(data?.detail) ? data.detail.map(item => item?.msg || item?.message || JSON.stringify(item)).join("; ") : "");
    const message = String(
      data?.error?.message
      || data?.error?.detail
      || (typeof data?.error === "string" ? data.error : "")
      || detailText
      || data?.message
      || data?.msg
      || `${response.status} ${response.statusText}`,
    );
    throw Object.assign(new Error(message), {
      code: errorCodeForStatus(response.ok ? serviceCode || 400 : response.status),
      status: response.ok ? serviceCode || 400 : response.status,
      requestId: response.headers?.get?.("x-request-id") || response.headers?.get?.("request-id")
        || data?.request_id || data?.error?.request_id || "",
      retryable: [408, 429].includes(response.ok ? serviceCode : response.status) || (response.ok ? serviceCode : response.status) >= 500,
    });
  }
  return data;
}

async function postJson(fetch, url, provider, body, options = {}) {
  try {
    return await responseJson(await fetch(url, {
      method: "POST",
      headers: headersFor(provider),
      body: JSON.stringify(body),
      signal: options.signal,
      outbound: {
        mode: provider?.networkMode || provider?.metadata?.networkMode || provider?.metadata?.legacyNetworkMode || "auto",
        requestClass: "billable",
        purpose: "model-execution",
        providerId: String(provider?.id || ""),
      },
    }));
  } catch (error) {
    error.stage ||= "provider-submit";
    // Only a proven connection failure is safe to submit again. A lost response
    // may represent a charged request, including on an unpinned provider route.
    if (!error.fallbackAllowed && (!error.status || error.status < 400) && error.submissionState !== "not_submitted") error.submissionState = "unknown";
    if (error.submissionState !== "not_submitted") error.retryable = false;
    throw error;
  }
}

async function getJson(fetch, url, provider, options = {}) {
  try { return await responseJson(await fetch(url, {
    headers: { accept: "application/json", ...headersFor(provider) },
    signal: options.signal,
    outbound: {
      mode: provider?.networkMode || provider?.metadata?.networkMode || provider?.metadata?.legacyNetworkMode || "auto",
      requestClass: "idempotent",
      purpose: options.purpose || "task-result",
      providerId: String(provider?.id || ""),
    },
  })); } catch (error) {
    error.stage ||= "provider-query";
    throw error;
  }
}

function collectMediaUrls(value, output = []) {
  if (!value) return output;
  if (typeof value === "string") {
    if (/^https?:\/\//i.test(value) || value.startsWith("data:")) output.push(value);
    return output;
  }
  if (Array.isArray(value)) {
    value.forEach((item) => collectMediaUrls(item, output));
    return output;
  }
  if (typeof value !== "object") return output;
  for (const [key, item] of Object.entries(value)) {
    if (["url", "result_url", "resultUrl", "image_url", "imageUrl", "imageURL", "image_urls", "imageUrls", "fileUrl", "fileURL", "outputUrl"].includes(key)) {
      collectMediaUrls(item, output);
    } else if (["data", "images", "result", "results", "output", "outputs", "content"].includes(key)) {
      collectMediaUrls(item, output);
    }
  }
  return output;
}

function uniqueMediaData(value) {
  return normalizeImageResultData(value);
}

function taskIdFrom(value) {
  return String(value?.data?.[0]?.task_id || value?.data?.task_id || value?.task_id || value?.data?.id || value?.id || "");
}

function taskState(value) {
  return String(value?.data?.status || value?.status || "").toLowerCase();
}

function isComplete(state) {
  return ["completed", "complete", "succeeded", "success", "finished", "done"].includes(state);
}

function isFailed(state) {
  return ["failed", "fail", "failure", "error", "rejected", "expired", "aborted", "cancelled", "canceled"].includes(state);
}

function abortError(signal) {
  return signal?.reason || Object.assign(new Error("Media request was cancelled."), { name: "AbortError", code: "REQUEST_ABORTED" });
}

function submittedTaskError(error) {
  if (error?.code === "UPSTREAM_TASK_FAILED" || error?.code === "jimeng_cli_task_failed") return error;
  error.code = "UPSTREAM_TASK_PENDING";
  error.retryable = false;
  delete error.fallbackAllowed;
  error.submissionState = "submitted";
  error.message = `任务已提交，暂时无法取得结果；可继续查询，系统不会重复提交。${String(error?.message || "")}`;
  return error;
}

async function waitForTask({ read, wait, signal, maxPolls = 150 }) {
  for (let index = 0; index < maxPolls; index += 1) {
    if (signal?.aborted) throw abortError(signal);
    if (index > 0) await wait(4_000, signal);
    let data;
    try { data = await read(); }
    catch (error) {
      if (signal?.aborted || error?.name === "AbortError" || error?.retryable === false) throw error;
      // GET retries cannot create another paid task. Keep the same task ID.
      continue;
    }
    const state = taskState(data);
    if (isComplete(state) || (!state && uniqueMediaData(data).length)) return data;
    if (isFailed(state)) {
      const upstreamTaskId = String(data?.data?.task_id || data?.data?.id || data?.task_id || data?.id || "");
      const requestId = String(data?.request_id || data?.data?.request_id || data?.error?.request_id || "");
      const status = Number(data?.data?.error?.code || data?.code || 0);
      throw Object.assign(
        new Error(extractTaskErrorMessage(data, "Media task failed.")),
        {
          code: "UPSTREAM_TASK_FAILED",
          retryable: false,
          ...(status >= 400 && status <= 599 ? { httpStatus: status } : {}),
          ...(upstreamTaskId ? { upstreamTaskId } : {}),
          ...(requestId ? { requestId } : {}),
        },
      );
    }
  }
  throw Object.assign(new Error("Media task timed out."), { code: "UPSTREAM_TIMEOUT", retryable: true });
}

async function waitForSubmittedTask(options) {
  try {
    return await waitForTask(options);
  } catch (error) {
    throw submittedTaskError(error);
  }
}

function defaultWait(delayMs, signal) {
  if (signal?.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal));
    };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, delayMs);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function isPublicRemoteMediaUrl(url) {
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

function normalizePromptReferenceTags(prompt, targetStyle = "zh") {
  const text = String(prompt || "");
  if (!text) return "";
  if (targetStyle === "en") {
    return text
      .replace(/@图(?:片)?\s*(\d+)/g, "@Image $1")
      .replace(/@视频\s*(\d+)/g, "@Video $1")
      .replace(/@音频\s*(\d+)/g, "@Audio $1");
  }
  return text
    .replace(/@Image\s*(\d+)/gi, "@图片$1")
    .replace(/@图(?!片)\s*(\d+)/g, "@图片$1")
    .replace(/@Video\s*(\d+)/gi, "@视频$1")
    .replace(/@Audio\s*(\d+)/gi, "@音频$1");
}

function collectVideoUrls(value, output = []) {
  if (!value) return output;
  if (typeof value === "string") {
    if (/^https?:\/\//i.test(value) || value.startsWith("data:video/")) output.push(value);
    return output;
  }
  if (Array.isArray(value)) {
    value.forEach((item) => collectVideoUrls(item, output));
    return output;
  }
  if (typeof value !== "object") return output;
  if (Array.isArray(value.videos)) {
    for (const item of value.videos) {
      if (typeof item === "string") collectVideoUrls(item, output);
      else if (item && typeof item === "object") {
        collectVideoUrls(item.url, output);
        collectVideoUrls(item.video_url, output);
        collectVideoUrls(item.videoUrl, output);
      }
    }
  }
  for (const key of ["video_url", "videoUrl", "fileUrl", "fileURL", "outputUrl", "url"]) {
    if (value[key] && key !== "last_frame_url") collectVideoUrls(value[key], output);
  }
  for (const key of ["data", "result", "results", "output", "outputs", "metadata", "content"]) {
    if (value[key]) collectVideoUrls(value[key], output);
  }
  return [...new Set(output.filter(Boolean))];
}

function extractLastFrameUrl(value) {
  if (!value || typeof value !== "object") return "";
  const candidates = [
    value?.data?.result?.videos?.[0]?.last_frame_url,
    value?.result?.videos?.[0]?.last_frame_url,
    value?.metadata?.last_frame_url,
    value?.data?.content?.last_frame_url,
    value?.data?.last_frame_url,
    value?.last_frame_url,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && /^https?:\/\//i.test(candidate.trim())) return candidate.trim();
  }
  return "";
}

function extractTaskProgress(value) {
  const rawPercent = value?.data?.progress ?? value?.progress;
  const percent = Number.isFinite(Number(rawPercent)) ? Math.max(0, Math.min(100, Math.round(Number(rawPercent)))) : null;
  const status = taskState(value);
  return {
    ...(percent === null ? {} : { percent }),
    ...(status ? { status } : {}),
  };
}

function extractTaskErrorMessage(value, fallback = "视频生成任务失败。") {
  const candidates = [
    value?.data?.error?.message,
    value?.data?.error?.detail,
    typeof value?.data?.error === "string" ? value.data.error : "",
    value?.data?.fail_reason,
    value?.data?.error_message,
    value?.data?.error_msg,
    value?.data?.reason,
    value?.data?.message,
    value?.error?.message,
    value?.error?.detail,
    typeof value?.error === "string" ? value.error : "",
    value?.metadata?.error?.message,
    typeof value?.metadata?.error === "string" ? value.metadata.error : "",
    value?.metadata?.fail_reason,
    value?.metadata?.reason,
    value?.metadata?.message,
    value?.fail_reason,
    value?.error_message,
    value?.error_msg,
    value?.reason,
    value?.detail,
    value?.message,
  ];
  for (const item of candidates) {
    const text = String(item || "").trim();
    if (text && text !== "[object Object]") return text;
  }
  return fallback;
}

async function itemToBlob(item, defaultName, defaultMime) {
  if (item?.blob instanceof Blob) {
    return {
      blob: item.blob,
      filename: String(item.filename || item.name || defaultName),
    };
  }
  const dataUrl = String(item?.dataUrl || (typeof item === "string" && item.startsWith("data:") ? item : "") || (typeof item?.url === "string" && item.url.startsWith("data:") ? item.url : "")).trim();
  if (dataUrl.startsWith("data:")) {
    const match = dataUrl.match(/^data:([^;,]+)?;base64,(.*)$/s);
    if (!match) throw Object.assign(new Error("无效的本地媒体数据格式。"), { code: "UPSTREAM_PROTOCOL", retryable: false });
    const mime = match[1] || defaultMime;
    const buffer = Buffer.from(match[2], "base64");
    return {
      blob: new Blob([buffer], { type: mime }),
      filename: String(item?.filename || item?.name || defaultName),
    };
  }
  return null;
}

async function itemToImageDataUrl(item) {
  if (typeof item === "string") return item.trim();
  if (isPublicRemoteMediaUrl(item?.url)) return String(item.url).trim();
  if (typeof item?.dataUrl === "string" && item.dataUrl.startsWith("data:")) return item.dataUrl;
  if (typeof item?.url === "string" && item.url.startsWith("data:")) return item.url;
  if (item?.blob instanceof Blob) {
    const bytes = Buffer.from(await item.blob.arrayBuffer());
    return `data:${item.blob.type || "image/png"};base64,${bytes.toString("base64")}`;
  }
  return "";
}

function sanitizeUploadFilename(filename, mimeType, kind) {
  const mime = String(mimeType || "").toLowerCase().split(";")[0].trim();
  const mimeExt = {
    "image/jpeg": "jpg",
    "image/jpg": "jpg",
    "image/png": "png",
    "image/webp": "webp",
    "image/gif": "gif",
    "video/mp4": "mp4",
    "video/quicktime": "mov",
    "video/webm": "webm",
    "audio/mpeg": "mp3",
    "audio/mp3": "mp3",
    "audio/wav": "wav",
    "audio/x-wav": "wav",
    "audio/flac": "flac",
    "audio/ogg": "ogg",
    "audio/aac": "aac",
  }[mime];
  const rawExt = String(filename || "").match(/\.([a-z0-9]{2,5})$/i)?.[1]?.toLowerCase() || "";
  const ext = mimeExt || rawExt || (kind === "video" ? "mp4" : kind === "audio" ? "mp3" : "png");
  const base = kind === "video" ? "reference_video" : kind === "audio" ? "reference_audio" : "reference_image";
  return `${base}.${ext}`;
}

let cachedSharpModule;
function loadSharpModule() {
  if (cachedSharpModule !== undefined) return cachedSharpModule;
  try {
    cachedSharpModule = require("sharp");
  } catch {
    cachedSharpModule = null;
  }
  return cachedSharpModule;
}

async function optimizeImageBlobForVideoUpload(file, { aggressive = false, sharpImpl } = {}) {
  if (!file?.blob) return file;
  const mime = String(file.blob.type || "").toLowerCase().split(";")[0].trim();
  if (!mime.startsWith("image/")) return file;
  const sharp = sharpImpl || loadSharpModule();
  if (typeof sharp !== "function") return file;
  const bytes = Number(file.blob.size || 0);
  const needsProactiveOptimize = bytes > 3 * 1024 * 1024 || (mime === "image/png" && bytes > 1.5 * 1024 * 1024);
  if (!aggressive && !needsProactiveOptimize) return file;
  try {
    const inputBuffer = Buffer.from(await file.blob.arrayBuffer());
    const meta = await sharp(inputBuffer).metadata();
    const maxDim = Math.max(Number(meta?.width || 0), Number(meta?.height || 0));
    if (aggressive) {
      let pipeline = sharp(inputBuffer)
        .rotate()
        .flatten({ background: "#000000" });
      if (maxDim > 1920) {
        pipeline = pipeline.resize({ width: 1920, height: 1920, fit: "inside", withoutEnlargement: true });
      }
      const out = await pipeline.toColorspace("srgb").jpeg({ quality: 85, mozjpeg: false, progressive: false }).toBuffer();
      return {
        ...file,
        blob: new Blob([out], { type: "image/jpeg" }),
        filename: "reference_image.jpg",
        optimized: "aggressive-jpeg",
      };
    }
    if (!meta?.hasAlpha) {
      let pipeline = sharp(inputBuffer).rotate().toColorspace("srgb");
      if (maxDim > 3840) {
        pipeline = pipeline.resize({ width: 2560, height: 2560, fit: "inside", withoutEnlargement: true });
      }
      let out = await pipeline.jpeg({ quality: 90, mozjpeg: true, progressive: false }).toBuffer();
      if (out.length > 3.5 * 1024 * 1024) {
        out = await sharp(inputBuffer)
          .rotate()
          .resize({ width: 2048, height: 2048, fit: "inside", withoutEnlargement: true })
          .toColorspace("srgb")
          .jpeg({ quality: 86, mozjpeg: false, progressive: false })
          .toBuffer();
      }
      if (out.length < bytes || mime === "image/png") {
        return {
          ...file,
          blob: new Blob([out], { type: "image/jpeg" }),
          filename: "reference_image.jpg",
          optimized: "jpeg",
        };
      }
      return file;
    }
    let alphaPipeline = sharp(inputBuffer).rotate();
    if (maxDim > 2560) {
      alphaPipeline = alphaPipeline.resize({ width: 2048, height: 2048, fit: "inside", withoutEnlargement: true });
    }
    const webpOut = await alphaPipeline.webp({ quality: 90 }).toBuffer();
    if (webpOut.length < bytes && webpOut.length <= 3.5 * 1024 * 1024) {
      return {
        ...file,
        blob: new Blob([webpOut], { type: "image/webp" }),
        filename: "reference_image.webp",
        optimized: "webp",
      };
    }
    return file;
  } catch {
    return file;
  }
}

function isUploadFileRejectionError(error) {
  const status = Number(error?.status || 0);
  const msg = String(error?.message || "");
  if (![400, 413, 415, 422, 502].includes(status)) return false;
  return /reject|file|size|format|unsupported|large|invalid.*image/i.test(msg);
}

function formatUploadFailureMessage(kind, error) {
  const label = kind === "video" ? "视频" : kind === "audio" ? "音频" : "图片";
  const raw = String(error?.message || error || "未知错误");
  if (/upload provider rejected the file/i.test(raw)) {
    return `上传参考${label}失败：中转站文件上传服务拒绝了该文件（${raw}），可能是中转站临时图床异常或限制了文件格式，请稍后重试或切换中转站。`;
  }
  return `上传参考${label}失败：${raw}`;
}

async function uploadMediaToOpenAiFiles(fetch, baseUrl, provider, item, kind, options = {}, cache = new Map()) {
  const directUrl = typeof item === "string" ? item.trim() : String(item?.url || "").trim();
  if (isPublicRemoteMediaUrl(directUrl)) return directUrl;
  const cacheKey = String(item?.sourceUrl || item?.url || item?.filename || "");
  if (cacheKey && cache.has(cacheKey)) return cache.get(cacheKey);
  const defaultMeta = kind === "video"
    ? { name: "reference.mp4", mime: "video/mp4" }
    : kind === "audio"
      ? { name: "reference.mp3", mime: "audio/mpeg" }
      : { name: "reference.png", mime: "image/png" };
  let file = await itemToBlob(item, defaultMeta.name, defaultMeta.mime);
  if (!file) {
    throw Object.assign(new Error(`参考${kind === "video" ? "视频" : kind === "audio" ? "音频" : "图片"}地址不可用，请重新选择素材。`), { code: "UPSTREAM_PROTOCOL", retryable: false });
  }
  if (file.blob.size > 50 * 1024 * 1024) {
    throw Object.assign(new Error(`参考素材 ${file.filename} 超过 50MB 上传上限，请先压缩后再提交。`), { code: "UPSTREAM_PROTOCOL", retryable: false });
  }
  if (kind === "image") {
    file = await optimizeImageBlobForVideoUpload(file, { sharpImpl: options.sharpImpl });
  }
  let usedAggressiveOptimize = false;
  const apiKey = providerApiKey(provider);
  const uploadUrl = joinProtocolUrl(baseUrl, "/v1/files/upload");
  const configuredMode = provider?.networkMode || provider?.metadata?.networkMode || provider?.metadata?.legacyNetworkMode || "auto";
  const routeModes = configuredMode === "auto" ? ["auto", "direct", "proxy"] : [configuredMode, configuredMode, configuredMode];
  let data;
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (attempt > 0) await defaultWait(700 * attempt, options.signal);
    const safeFilename = sanitizeUploadFilename(file.filename, file.blob.type, kind);
    const form = new FormData();
    form.append("file", file.blob, safeFilename);
    const routeMode = routeModes[attempt] || configuredMode;
    try {
      const response = await fetch(uploadUrl, {
        method: "POST",
        headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {},
        body: form,
        signal: options.signal,
        outbound: {
          mode: routeMode,
          requestClass: "idempotent",
          purpose: "media-reference-upload",
          providerId: String(provider?.id || ""),
        },
      });
      data = await responseJson(response);
      lastError = null;
      break;
    } catch (error) {
      if (!(error?.code === "outbound_proxy_unavailable" && lastError)) {
        lastError = error;
      }
      const status = Number(error?.status || 0);
      console.warn(`[video-upload] attempt=${attempt + 1} route=${routeMode} file=${safeFilename} bytes=${file.blob.size} opt=${file.optimized || "orig"} status=${status} err=${String(error?.message || error).slice(0, 180)}`);
      if (kind === "image" && !usedAggressiveOptimize && isUploadFileRejectionError(error)) {
        const transcoded = await optimizeImageBlobForVideoUpload(file, { aggressive: true, sharpImpl: options.sharpImpl });
        usedAggressiveOptimize = true;
        if (transcoded && transcoded.blob !== file.blob) {
          file = transcoded;
        }
      }
      const canRetry = !options.signal?.aborted
        && error?.name !== "AbortError"
        && (status === 502 || status === 503 || status === 504 || status === 408 || error?.retryable === true || error?.code === "outbound_proxy_unavailable" || (kind === "image" && isUploadFileRejectionError(error)));
      if (!canRetry || attempt >= 2) break;
    }
  }
  if (lastError) {
    throw Object.assign(new Error(formatUploadFailureMessage(kind, lastError)), {
      code: lastError.code || "UPSTREAM_UNAVAILABLE",
      status: lastError.status || 502,
      retryable: Boolean(lastError.retryable),
    });
  }
  const uploadedUrl = String(data?.url || data?.data?.url || "").trim();
  if (!uploadedUrl) {
    throw Object.assign(new Error("中转站文件直传接口未返回可用的公网 URL。"), { code: "UPSTREAM_PROTOCOL", retryable: false });
  }
  if (cacheKey) cache.set(cacheKey, uploadedUrl);
  return uploadedUrl;
}

async function uploadMediaToApimart(fetch, baseUrl, provider, item, kind, options = {}, cache = new Map()) {
  const directUrl = typeof item === "string" ? item.trim() : String(item?.url || "").trim();
  if (isPublicRemoteMediaUrl(directUrl)) return directUrl;
  const cacheKey = String(item?.sourceUrl || item?.url || item?.filename || "");
  if (cacheKey && cache.has(cacheKey)) return cache.get(cacheKey);
  const metaByKind = {
    image: { endpoint: "/v1/uploads/images?retention_days=3", name: "reference.png", mime: "image/png", maxBytes: 30 * 1024 * 1024, label: "图片", limitText: "30MB" },
    video: { endpoint: "/v1/uploads/videos?retention_days=3", name: "reference.mp4", mime: "video/mp4", maxBytes: 50 * 1024 * 1024, label: "视频", limitText: "50MB" },
    audio: { endpoint: "/v1/uploads/audios?retention_days=3", name: "reference.mp3", mime: "audio/mpeg", maxBytes: 15 * 1024 * 1024, label: "音频", limitText: "15MB" },
  };
  const cfg = metaByKind[kind] || metaByKind.image;
  let file = await itemToBlob(item, cfg.name, cfg.mime);
  if (!file) {
    throw Object.assign(new Error(`参考${cfg.label}地址不可用，请重新选择素材。`), { code: "UPSTREAM_PROTOCOL", retryable: false });
  }
  if (file.blob.size > cfg.maxBytes) {
    throw Object.assign(new Error(`参考${cfg.label} ${file.filename} 超过 APIMart 单文件 ${cfg.limitText} 上传上限，请先压缩后再提交。`), { code: "UPSTREAM_PROTOCOL", retryable: false });
  }
  if (kind === "image") {
    file = await optimizeImageBlobForVideoUpload(file, { sharpImpl: options.sharpImpl });
  }
  let usedAggressiveOptimize = false;
  const apiKey = providerApiKey(provider);
  const uploadUrl = joinProtocolUrl(baseUrl, cfg.endpoint);
  const configuredMode = provider?.networkMode || provider?.metadata?.networkMode || provider?.metadata?.legacyNetworkMode || "auto";
  const routeModes = configuredMode === "auto" ? ["auto", "direct", "proxy"] : [configuredMode, configuredMode, configuredMode];
  let data;
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (attempt > 0) await defaultWait(700 * attempt, options.signal);
    const safeFilename = sanitizeUploadFilename(file.filename, file.blob.type, kind);
    const form = new FormData();
    form.append("file", file.blob, safeFilename);
    const routeMode = routeModes[attempt] || configuredMode;
    try {
      const response = await fetch(uploadUrl, {
        method: "POST",
        headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {},
        body: form,
        signal: options.signal,
        outbound: {
          mode: routeMode,
          requestClass: "idempotent",
          purpose: "apimart-media-upload",
          providerId: String(provider?.id || ""),
        },
      });
      data = await responseJson(response);
      lastError = null;
      break;
    } catch (error) {
      if (!(error?.code === "outbound_proxy_unavailable" && lastError)) {
        lastError = error;
      }
      const status = Number(error?.status || 0);
      console.warn(`[apimart-upload] attempt=${attempt + 1} route=${routeMode} file=${safeFilename} bytes=${file.blob.size} opt=${file.optimized || "orig"} status=${status} err=${String(error?.message || error).slice(0, 180)}`);
      if (kind === "image" && !usedAggressiveOptimize && isUploadFileRejectionError(error)) {
        const transcoded = await optimizeImageBlobForVideoUpload(file, { aggressive: true, sharpImpl: options.sharpImpl });
        usedAggressiveOptimize = true;
        if (transcoded && transcoded.blob !== file.blob) {
          file = transcoded;
        }
      }
      const canRetry = !options.signal?.aborted
        && error?.name !== "AbortError"
        && (status === 502 || status === 503 || status === 504 || status === 408 || error?.retryable === true || error?.code === "outbound_proxy_unavailable" || (kind === "image" && isUploadFileRejectionError(error)));
      if (!canRetry || attempt >= 2) break;
    }
  }
  if (lastError) {
    throw Object.assign(new Error(formatUploadFailureMessage(kind, lastError)), {
      code: lastError.code || "UPSTREAM_UNAVAILABLE",
      status: lastError.status || 502,
      retryable: Boolean(lastError.retryable),
    });
  }
  const uploadedUrl = String(data?.url || data?.data?.url || "").trim();
  if (!isPublicRemoteMediaUrl(uploadedUrl)) {
    throw Object.assign(new Error(`APIMart ${cfg.label}上传接口未返回可用的公网 URL。`), { code: "UPSTREAM_PROTOCOL", retryable: false });
  }
  if (cacheKey) cache.set(cacheKey, uploadedUrl);
  return uploadedUrl;
}

function normalizeSeedanceDuration(raw, profile) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return undefined;
  const num = Number(raw);
  if (num === -1) {
    if (!profile?.duration?.supportsAuto) {
      throw Object.assign(new Error("当前视频模型不支持自动时长（-1），请指定具体秒数。"), { code: "UPSTREAM_PROTOCOL", retryable: false });
    }
    return -1;
  }
  const min = Number(profile?.duration?.min || 4);
  const max = Number(profile?.duration?.max || 15);
  if (!Number.isInteger(num) || num < min || num > max) {
    throw Object.assign(new Error(`当前模型仅支持 ${min}–${max} 秒的整数时长${profile?.duration?.supportsAuto ? "或自动时长（-1）" : ""}。`), { code: "UPSTREAM_PROTOCOL", retryable: false });
  }
  return num;
}

function normalizeApimartVideoResolution(raw, profile) {
  const value = String(raw || "").trim().toLowerCase();
  if (!value) return undefined;
  const mapped = value === "native1080p" ? "1080p" : value === "native4k" ? "4k" : value;
  const allowed = profile?.resolutions?.length ? profile.resolutions.map(v => String(v).toLowerCase()) : ["480p", "720p", "1080p", "4k"];
  if (!allowed.includes(mapped)) {
    throw Object.assign(new Error(`当前模型仅支持分辨率 ${allowed.join(" / ")}，不支持 ${raw}。`), { code: "UPSTREAM_PROTOCOL", retryable: false });
  }
  return mapped;
}

function normalizeSeedanceRatio(raw, allowed) {
  const value = String(raw || "").trim().toLowerCase();
  if (!value) return undefined;
  const mapped = value === "auto" ? "adaptive" : value;
  const list = Array.isArray(allowed) && allowed.length ? allowed.map(v => String(v).toLowerCase()) : ImageResolutionRules.SEEDANCE_VIDEO_RATIOS;
  return list.includes(mapped) ? mapped : undefined;
}

function extractVideoInputs(input = {}) {
  const images = Array.isArray(input.inputImages) ? input.inputImages : Array.isArray(input.images) ? input.images : [];
  const videos = Array.isArray(input.inputVideos) ? input.inputVideos : Array.isArray(input.videos) ? input.videos : [];
  const audios = Array.isArray(input.inputAudios) ? input.inputAudios : Array.isArray(input.audios) ? input.audios : [];
  return { images, videos, audios };
}

function createMediaProtocolAdapters({ wait = defaultWait, maxPolls = 150, executeComfyVideo, jimengCliService } = {}) {
  async function submittedTask(provider, model, protocol, options, submit, readTaskId = taskIdFrom, intent = "") {
    const resume = options.resumeTask;
    if (resume) {
      const sameModel = resume.modelId === modelId(model)
        || (Array.isArray(model.metadata?.legacyModelIds) && model.metadata.legacyModelIds.includes(resume.modelId));
      if (resume.protocol !== protocol || resume.providerId !== provider.id || !sameModel
        || resume.baseUrl !== providerBaseUrl(provider) || !resume.taskId) {
        throw Object.assign(new Error("原任务的 API 配置已变更，请恢复原配置后继续查询。"), { retryable: false });
      }
      return { task_id: resume.taskId };
    }
    const result = await submit();
    const taskId = readTaskId(result);
    if (taskId) {
      try { await options.onTaskSubmitted?.({ protocol, providerId: provider.id, modelId: modelId(model), baseUrl: providerBaseUrl(provider), taskId, ...(intent ? { intent } : {}) }); }
      catch (error) { throw submittedTaskError(error); }
    }
    return result;
  }
  const apimart = {
    async fetchModels({ provider, options, fetch }) {
      const result = await getJson(fetch, joinProtocolUrl(providerBaseUrl(provider), "/v1/models"), provider, { ...options, purpose: "model-discovery" });
      if (!Array.isArray(result?.data)) {
        throw Object.assign(new Error("APIMart 模型目录格式无效。"), { code: "UPSTREAM_PROTOCOL", retryable: false });
      }
      return (Array.isArray(result.data) ? result.data : []).map(item => String(item.id || "")).filter(Boolean);
    },
    async execute({ provider, model, intent, input = {}, params = {}, options = {}, fetch }) {
      if (intent !== "image.generate" && intent !== "image.edit") throw new Error(`APIMart does not support ${intent}.`);
      const baseUrl = providerBaseUrl(provider);
      const images = await serializedImages(input);
      if (intent === "image.edit" && !images.length && !options.resumeTask) throw Object.assign(new Error("Image edit requires at least one prepared reference image."), { code: "UPSTREAM_PROTOCOL", retryable: false });
      const mapping = model?.protocolExecution?.operations?.[intent];
      if (mapping) {
        const configuredModel = { ...model, upstreamModel: upstreamModelId(model) };
        const requestInput = { ...input, images };
        const protocolKey = mappedImageProtocolKey(mapping);
        const readTaskId = value => {
          if (!mapping.response.taskId) return "";
          const selected = selectMappedPath(value, mapping.response.taskId);
          return ["string", "number"].includes(typeof selected) ? String(selected) : "";
        };
        const submitted = await submittedTask(provider, model, protocolKey, options, () => postJson(
          fetch, joinProtocolUrl(providerBaseUrl(provider), mapping.path), provider,
          buildMappedImageRequest(mapping, configuredModel, requestInput, params), options,
        ), readTaskId, intent);
        const parseResult = value => {
          const selected = selectMappedPath(value, mapping.response.result);
          const normalized = uniqueMediaData(Array.isArray(selected) ? selected : selected ? [selected] : []);
          if (normalized.length) return { data: normalized };
          if (typeof selected === "string" && /^https?:\/\//i.test(selected)) return { data: [{ url: selected }] };
          return { data: [] };
        };
        if (!mapping.response.taskId) {
          const direct = parseResult(submitted);
          if (!direct.data.length) throw Object.assign(new Error("映射响应没有返回图片结果。"), { retryable: false });
          return direct;
        }
        const taskId = options.resumeTask?.taskId || readTaskId(submitted);
        if (!taskId) throw Object.assign(new Error("映射响应没有任务 ID。"), { retryable: false, submissionState: "unknown" });
        const response = mapping.response;
        let completed;
        for (let index = 0; index < maxPolls; index += 1) {
          if (options.signal?.aborted) throw abortError(options.signal);
          if (index) await wait(4_000, options.signal);
          let result;
          try {
            result = await getJson(fetch, joinProtocolUrl(providerBaseUrl(provider),
              response.poll.path.replace("{taskId}", encodeURIComponent(taskId))), provider, options);
          } catch (error) {
            if (options.signal?.aborted || error?.retryable === false) throw submittedTaskError(error);
            continue;
          }
          const state = String(selectMappedPath(result, response.status) || "").toLowerCase();
          if (response.failed.map(value => value.toLowerCase()).includes(state)) {
            throw Object.assign(new Error("模型异步任务执行失败。"), {
              code: "UPSTREAM_TASK_FAILED", retryable: false, submissionState: "submitted",
              upstreamTaskId: String(taskId || ""),
              baseUrl: providerBaseUrl(provider),
              requestId: String(result?.request_id || result?.data?.request_id || ""),
            });
          }
          if (response.completed.map(value => value.toLowerCase()).includes(state)) { completed = result; break; }
        }
        if (!completed) throw submittedTaskError(Object.assign(new Error("读取模型异步任务状态超时。"), {
          code: "UPSTREAM_TIMEOUT", retryable: false, submissionState: "submitted",
        }));
        const result = parseResult(completed);
        if (!result.data.length) throw Object.assign(new Error("异步任务完成，但协议映射没有找到图片结果。"), { retryable: false });
        return { ...result, task_id: taskId };
      }
      const parameterModel = { ...model, providerProtocol: model?.providerProtocol || provider?.protocol || provider?.providerProtocol,
        providerHost: model?.providerHost || providerBaseUrl(provider) };
      const midjourney = isMidjourneyModel(parameterModel);
      const apib = providerHasHost(provider, "apib.ai") && !midjourney;
      const midjourneyMode = midjourney ? midjourneyOperation(params) : "";
      const midjourneyImages = midjourney ? images.slice(0, 4) : images;
      // Imagine accepts up to four references, so a longer list is trimmed; blend
      // has a strict window and is validated against the original list.
      if (midjourney) assertMidjourneyReferences(midjourneyMode, images);
      const legacyApimartParams = apimartImageParams(params);
      // The transport-level image_size/aspect_ratio aliases describe Gemini
      // generateContent. APIMart's task API accepts these as size+resolution,
      // which are already mapped explicitly below.
      delete legacyApimartParams.aspect_ratio;
      delete legacyApimartParams.image_size;
      const submitted = await submittedTask(provider, model, "apimart", options, () => postJson(
        fetch,
        joinProtocolUrl(baseUrl, midjourney ? MIDJOURNEY_ENDPOINTS[midjourneyMode] : "/v1/images/generations"),
        provider,
        midjourney ? midjourneyRequestBody(midjourneyMode, String(input.prompt || ""), params, midjourneyImages, parameterModel) : {
          model: upstreamModelId(model),
          prompt: String(input.prompt || ""),
          n: Math.max(1, Math.min(4, Number(params.n || 1))),
          size: apib ? normalizeApimartSize(params.size, APIB_RATIOS, "auto") : normalizeApimartSize(params.size),
          resolution: normalizeApimartResolution(params.resolution || params.imageSize, params.size),
          ...legacyApimartParams,
          ...(apib ? { official_fallback: false } : {}),
          ...(images.length ? { image_urls: images } : {}),
        },
        options,
      ), taskIdFrom, intent);
      const taskId = taskIdFrom(submitted);
      const direct = uniqueMediaData(submitted);
      if (direct.length) return { data: direct, ...(taskId ? { task_id: taskId } : {}) };
      if (!taskId) throw Object.assign(new Error("APIMart did not return a task id."), { retryable: false });
      const completed = await waitForSubmittedTask({
        wait,
        maxPolls,
        signal: options.signal,
        read: () => getJson(fetch, joinProtocolUrl(baseUrl, `/v1/tasks/${encodeURIComponent(taskId)}`), provider, options),
      });
      const data = uniqueMediaData(completed);
      if (!data.length) throw Object.assign(new Error("APIMart completed without media output."), { retryable: false });
      return { data, task_id: taskId };
    },
  };

  const imageRelay = {
    async execute({ provider, model, intent, input = {}, params = {}, options = {}, fetch }) {
      if (intent !== "image.generate" && intent !== "image.edit") throw new Error(`Image relay does not support ${intent}.`);
      const baseUrl = providerBaseUrl(provider);
      const images = await serializedImages(input);
      const submitted = await submittedTask(provider, model, "image-relay", options, () => postJson(fetch, joinProtocolUrl(baseUrl, "/v1/api/generate"), provider, {
        model: upstreamModelId(model),
        prompt: String(input.prompt || ""),
        replyType: "json",
        ...(params.size ? { aspectRatio: params.size } : {}),
        ...(params.resolution ? { imageSize: params.resolution } : {}),
        ...(images.length ? { images } : {}),
      }, options));
      const direct = uniqueMediaData(submitted);
      const taskId = taskIdFrom(submitted);
      if (direct.length) return { data: direct, ...(taskId ? { task_id: taskId } : {}) };
      if (!taskId) throw Object.assign(new Error("Image relay did not return output or a task id."), { retryable: false });
      const completed = await waitForSubmittedTask({
        wait,
        maxPolls,
        signal: options.signal,
        read: () => getJson(fetch, `${joinProtocolUrl(baseUrl, "/v1/api/result")}?id=${encodeURIComponent(taskId)}`, provider, options),
      });
      const data = uniqueMediaData(completed);
      if (!data.length) throw Object.assign(new Error("Image relay completed without image output."), { retryable: false });
      return { data, task_id: taskId };
    },
  };

  const comfyui = {
    available: typeof executeComfyVideo === "function",
    async execute(request) {
      if (request.intent !== "video.generate" || typeof executeComfyVideo !== "function") {
        throw new Error(`ComfyUI adapter does not support ${request.intent}.`);
      }
      return executeComfyVideo(request);
    },
  };

  const generic = {
    async execute({ provider, model, intent, input = {}, params = {}, options = {}, fetch }) {
      return postJson(fetch, providerBaseUrl(provider), provider, {
        model: modelId(model),
        intent,
        ...input,
        ...params,
      }, options);
    },
  };

  const audio = {
    async execute(request) {
      const { provider, model, intent, input = {}, params = {}, options = {}, fetch } = request;
      if (intent !== "audio.generate") throw new Error("音频协议不支持当前生成能力。");
      if (!["audio-speech", "audio.speech"].includes(String(model.protocol || model.modelProtocol))) return generic.execute(request);
      if (input.reference_audio || input.inputAudio) throw new Error("当前语音合成协议不支持参考音频。");
      const voice = typeof params.voice === "string" ? params.voice.trim() : "";
      if (!voice) throw Object.assign(new Error("请在模型配置或生成参数中填写此服务支持的声音 ID。"), { code: "UPSTREAM_PROTOCOL", retryable: false });
      const format = String(params.response_format || "mp3");
      if (!["mp3", "opus", "aac", "flac", "wav", "pcm"].includes(format)) throw new Error("所选音频格式不受语音合成协议支持。");
      if (format === "pcm") throw new Error("原始 PCM 没有可播放的文件头，请选择 WAV 或其他音频格式。");
      const body = { model: upstreamModelId(model), input: String(input.prompt || ""), voice, response_format: format };
      if (params.speed !== undefined) {
        const speed = Number(params.speed);
        if (!Number.isFinite(speed) || speed < 0.25 || speed > 4) throw new Error("语速必须在 0.25 到 4 之间。");
        body.speed = speed;
      }
      if (params.instructions !== undefined && !/^tts-1(?:-hd)?$/.test(upstreamModelId(model))) body.instructions = String(params.instructions);
      const response = await fetch(joinProtocolUrl(providerBaseUrl(provider), "/v1/audio/speech"), {
        method: "POST", headers: headersFor(provider), body: JSON.stringify(body), signal: options.signal,
        outbound: {
          mode: provider?.networkMode || provider?.metadata?.networkMode || provider?.metadata?.legacyNetworkMode || "auto",
          requestClass: "billable", purpose: "model-execution", providerId: String(provider?.id || ""),
        },
      });
      const contentType = String(response.headers.get("content-type") || "").split(";")[0].toLowerCase();
      if (!response.ok || /json/.test(contentType)) return responseJson(response);
      const types = { mp3: "audio/mpeg", opus: "audio/ogg", aac: "audio/aac", flac: "audio/flac", wav: "audio/wav" };
      if (contentType && !/^audio\/(?:mpeg|mp3|wav|x-wav|ogg|opus|aac|flac)$/.test(contentType) && contentType !== "application/octet-stream") throw new Error("语音接口没有返回可播放的音频文件。");
      const limit = 23 * 1024 * 1024;
      const chunks = []; let length = 0;
      if (Number(response.headers.get("content-length")) > limit) { await response.body?.cancel(); throw new Error("返回的音频文件超过 24 MB，请缩短文本。"); }
      for await (const chunk of response.body) { length += chunk.length; if (length > limit) throw new Error("返回的音频文件超过 24 MB，请缩短文本。"); chunks.push(Buffer.from(chunk)); }
      if (!length) throw new Error("语音接口返回了空音频文件。");
      const mime = /^audio\//.test(contentType) ? contentType : types[format];
      return { audio_base64: Buffer.concat(chunks).toString("base64"), mime_type: mime };
    },
  };

  function cliError(code, safeMessage, extra = {}) {
    return Object.assign(new Error(safeMessage), { code, safeMessage, retryable: false, ...extra });
  }

  function safeCliError(error) {
    return cliError(
      String(error?.code || "jimeng_cli_runtime_error"),
      String(error?.safeMessage || "即梦 CLI 执行失败，请检查本机运行状态后继续。"),
      {
        ...(error?.retryable === true ? { retryable: true } : {}),
        ...(error?.name === "AbortError" ? { name: "AbortError" } : {}),
        ...(["not_submitted", "unknown", "submitted"].includes(error?.submissionState) ? { submissionState: error.submissionState } : {}),
      },
    );
  }

  const jimengCli = {
    available: typeof jimengCliService?.generate === "function",
    async fetchModels() {
      if (typeof jimengCliService?.models !== "function") throw cliError("jimeng_cli_unavailable", "即梦 CLI 尚未就绪，请先配置本机 CLI。");
      try { return await jimengCliService.models(); }
      catch (error) { throw safeCliError(error); }
    },
    async execute({ provider, model, intent, input = {}, params = {}, options = {} }) {
      if (typeof jimengCliService?.generate !== "function") throw cliError("jimeng_cli_unavailable", "即梦 CLI 尚未就绪，请先配置本机 CLI。");
      if (!["image.generate", "image.edit", "video.generate"].includes(intent)) throw cliError("jimeng_cli_unsupported_intent", "即梦 CLI 不支持此能力。");
      const resume = options.resumeTask;
      if (resume && (resume.protocol !== "cli:jimeng" || resume.providerId !== provider.id
        || resume.modelId !== modelId(model) || resume.baseUrl !== "" || typeof resume.taskId !== "string" || !resume.taskId.trim())) {
        throw cliError("UPSTREAM_PROTOCOL", "原任务的即梦配置已变更，请恢复原配置后继续查询。");
      }
      try {
        const references = resume ? [] : await serializedImages(input);
        if (!resume && intent === "image.edit" && !references.length) {
          throw cliError("jimeng_cli_request_invalid", "图片编辑需要至少一张参考图片。");
        }
        const requestFor = (task) => ({
          providerId: String(provider?.id || ""),
          modelId: upstreamModelId(model),
          publicModelId: modelId(model),
          intent,
          prompt: String(input.prompt || ""),
          references: task ? [] : references,
          params,
          signal: options.signal,
          resumeTask: task,
          ...(task || !options.onTaskSubmitted ? {} : {
            onTaskSubmitted: async (submitted) => {
              const taskId = String(submitted?.taskId || submitted?.task_id || "").trim();
              if (!taskId) throw cliError("jimeng_cli_task_invalid", "即梦任务已提交，但没有有效任务编号。", { submissionState: "unknown" });
              try {
                await options.onTaskSubmitted({
                  protocol: "cli:jimeng",
                  providerId: String(provider?.id || ""),
                  modelId: modelId(model),
                  baseUrl: "",
                  taskId,
                });
              } catch {
                throw cliError("UPSTREAM_TASK_PENDING", "即梦任务已提交，但保存任务状态失败；请勿重复提交。", { submissionState: "submitted" });
              }
            },
          }),
        });
        const submitted = await jimengCliService.generate(requestFor(resume));
        const direct = uniqueMediaData(submitted);
        const submittedTaskId = taskIdFrom(submitted);
        const progress = submitted?.progress && typeof submitted.progress === "object" ? submitted.progress : null;
        if (direct.length) return { data: direct, ...(submittedTaskId ? { task_id: submittedTaskId } : {}) };
        if (!submittedTaskId) {
          throw cliError("jimeng_cli_task_invalid", "即梦任务已提交，但没有有效任务编号。", { submissionState: "unknown" });
        }
        // The video endpoint keeps its own polling loop, so a submitted clip reports
        // back right away. Waiting here for minutes would hide the queue position and
        // turn a slow Dreamina queue into what looks like a failed request.
        if (intent === "video.generate") {
          return { data: [], task_id: submittedTaskId, ...(progress ? { progress } : {}) };
        }
        const task = {
          protocol: "cli:jimeng",
          providerId: String(provider?.id || ""),
          modelId: modelId(model),
          baseUrl: "",
          taskId: submittedTaskId,
        };
        const completed = await waitForSubmittedTask({
          wait,
          maxPolls,
          signal: options.signal,
          read: () => jimengCliService.generate(requestFor(task)),
        });
        const data = uniqueMediaData(completed);
        if (!data.length) {
          throw cliError("jimeng_cli_task_invalid", "即梦任务已完成，但没有返回图片结果。", { submissionState: "submitted" });
        }
        return { data, task_id: taskIdFrom(completed) || submittedTaskId };
      } catch (error) {
        throw safeCliError(error);
      }
    },
  };

  const apimartVideo = {
    async fetchModels({ provider, options, fetch }) {
      const result = await getJson(fetch, joinProtocolUrl(providerBaseUrl(provider), "/v1/models"), provider, { ...options, purpose: "model-discovery" });
      if (!Array.isArray(result?.data)) {
        throw Object.assign(new Error("APIMart 模型目录格式无效。"), { code: "UPSTREAM_PROTOCOL", retryable: false });
      }
      return result.data.map(item => String(item.id || "")).filter(Boolean);
    },
    async execute({ provider, model, intent, input = {}, params = {}, options = {}, fetch }) {
      if (intent !== "video.generate") throw new Error(`APIMart 视频协议不支持 ${intent}。`);
      const baseUrl = providerBaseUrl(provider);
      const upstreamModel = upstreamModelId(model);
      const profile = ImageResolutionRules.videoProfileFor(
        { id: modelId(model), modelId: upstreamModel, modelProtocol: "apimart-video", providerHost: baseUrl },
      );

      if (options.resumeTask) {
        const resume = options.resumeTask;
        const sameModel = resume.modelId === modelId(model)
          || (Array.isArray(model.metadata?.legacyModelIds) && model.metadata.legacyModelIds.includes(resume.modelId));
        if (resume.protocol !== "apimart-video" || resume.providerId !== provider.id || !sameModel
          || resume.baseUrl !== baseUrl || !resume.taskId) {
          throw Object.assign(new Error("原视频任务的 API 配置已变更，请恢复原配置后继续查询。"), { retryable: false });
        }
        const statusData = await getJson(
          fetch,
          joinProtocolUrl(baseUrl, `/v1/tasks/${encodeURIComponent(resume.taskId)}`),
          provider,
          options,
        );
        const state = taskState(statusData);
        const progress = extractTaskProgress(statusData);
        if (isFailed(state)) {
          throw Object.assign(new Error(extractTaskErrorMessage(statusData, "APIMart 视频生成失败。")), {
            code: "UPSTREAM_TASK_FAILED", retryable: false, terminalFailure: true,
            upstreamTaskId: String(resume.taskId || ""),
            baseUrl,
            requestId: String(statusData?.request_id || statusData?.data?.request_id || ""),
          });
        }
        const urls = collectVideoUrls(statusData);
        if (isComplete(state) || (!state && urls.length)) {
          const lastFrameUrl = extractLastFrameUrl(statusData);
          if (!urls.length) {
            throw Object.assign(new Error("视频任务已完成，但上游未返回视频地址。"), { code: "UPSTREAM_PROTOCOL", retryable: false });
          }
          return {
            data: urls.map(url => ({ url, ...(lastFrameUrl ? { last_frame_url: lastFrameUrl } : {}) })),
            task_id: resume.taskId,
            ...(lastFrameUrl ? { lastFrameUrl } : {}),
            progress: { percent: 100, status: "completed" },
          };
        }
        return { data: [], task_id: resume.taskId, progress };
      }

      const { images, videos, audios } = extractVideoInputs(input);
      if (images.length > profile.references.maxImages) {
        throw Object.assign(new Error(`当前模型最多支持 ${profile.references.maxImages} 张参考图，当前已传入 ${images.length} 张。`), { code: "UPSTREAM_PROTOCOL", retryable: false });
      }
      if (videos.length > profile.references.maxVideos) {
        throw Object.assign(new Error(`当前模型最多支持 ${profile.references.maxVideos} 个参考视频，当前已传入 ${videos.length} 个。`), { code: "UPSTREAM_PROTOCOL", retryable: false });
      }
      if (audios.length > profile.references.maxAudios) {
        throw Object.assign(new Error(`当前模型最多支持 ${profile.references.maxAudios} 段参考音频，当前已传入 ${audios.length} 段。`), { code: "UPSTREAM_PROTOCOL", retryable: false });
      }

      const uploadCache = new Map();
      const videoUrls = [];
      for (const item of videos) {
        videoUrls.push(await uploadMediaToApimart(fetch, baseUrl, provider, item, "video", options, uploadCache));
      }
      const audioUrls = [];
      for (const item of audios) {
        audioUrls.push(await uploadMediaToApimart(fetch, baseUrl, provider, item, "audio", options, uploadCache));
      }
      if (audioUrls.length && !images.length && !videoUrls.length && !profile.references.supportsAudioOnly) {
        throw Object.assign(new Error("Seedance 2.0 不支持纯音频参考，请至少搭配 1 张图片或 1 段视频（或切换至 Seedance 2.5）。"), { code: "UPSTREAM_PROTOCOL", retryable: false });
      }

      const preparedImages = [];
      for (const item of images) {
        const url = await uploadMediaToApimart(fetch, baseUrl, provider, item, "image", options, uploadCache);
        if (!url) continue;
        const role = typeof item === "object" ? String(item.role || "").trim().toLowerCase() : "";
        preparedImages.push({ url, role });
      }

      const taskType = String(params.omni_reference_task_type || "auto").trim().toLowerCase();
      if ((taskType === "edit" || taskType === "extend") && !videoUrls.length) {
        throw Object.assign(new Error(`「${taskType === "edit" ? "视频编辑" : "视频延长"}」模式至少需要 1 个参考视频。`), { code: "UPSTREAM_PROTOCOL", retryable: false });
      }

      const isT2vMode = String(params.reference_mode || "").toLowerCase() === "t2v";
      const wantsFirstLast = !isT2vMode && !videoUrls.length && !audioUrls.length && preparedImages.length > 0 && preparedImages.length <= 2
        && (String(params.reference_mode || "").toLowerCase() === "first_last"
          || preparedImages.some(item => item.role === "first_frame" || item.role === "last_frame"));

      let size = normalizeSeedanceRatio(params.size || params.aspect_ratio || params.aspectRatio, profile.ratios);
      let duration = normalizeSeedanceDuration(params.duration, profile);
      const resolution = normalizeApimartVideoResolution(params.resolution, profile);

      if (wantsFirstLast || taskType === "edit" || taskType === "extend") {
        size = "adaptive";
      }
      if (taskType === "edit") {
        duration = -1;
      }

      const body = {
        model: upstreamModel,
        prompt: normalizePromptReferenceTags(input.prompt, "zh"),
        ...(size ? { size } : {}),
        ...(resolution ? { resolution } : {}),
        ...(duration !== undefined ? { duration } : {}),
        ...(typeof params.generate_audio === "boolean" ? { generate_audio: params.generate_audio } : {}),
        ...(params.seed !== undefined && params.seed !== "" && Number.isInteger(Number(params.seed)) ? { seed: Number(params.seed) } : {}),
        ...(typeof params.return_last_frame === "boolean" ? { return_last_frame: params.return_last_frame } : {}),
        ...(typeof params.watermark === "boolean" ? { watermark: params.watermark } : {}),
      };
      if (profile.controls.outputFormats.includes(String(params.output_format || "").toLowerCase())) {
        body.output_format = String(params.output_format).toLowerCase();
      }
      if (profile.controls.taskTypes.includes(taskType) && taskType !== "auto") {
        body.omni_reference_task_type = taskType;
      }
      if (params.web_search === true && profile.controls.webSearch) {
        body.tools = [{ type: "web_search" }];
      }
      if (!isT2vMode) {
        if (wantsFirstLast) {
          body.image_with_roles = preparedImages.map((item, idx) => ({
            url: item.url,
            role: item.role || (idx === 0 ? "first_frame" : idx === 1 ? "last_frame" : "reference_image"),
          }));
        } else if (preparedImages.length) {
          body.image_urls = preparedImages.map(item => item.url);
        }
        if (videoUrls.length) body.video_urls = videoUrls;
        if (audioUrls.length) body.audio_urls = audioUrls;
      }

      const submitted = await submittedTask(
        provider,
        model,
        "apimart-video",
        options,
        () => postJson(fetch, joinProtocolUrl(baseUrl, "/v1/videos/generations"), provider, body, options),
        taskIdFrom,
        intent,
      );
      const taskId = taskIdFrom(submitted);
      const direct = collectVideoUrls(submitted);
      if (direct.length) return { data: direct.map(url => ({ url })), ...(taskId ? { task_id: taskId } : {}) };
      if (!taskId) throw Object.assign(new Error("APIMart 视频接口未返回任务编号。"), { code: "UPSTREAM_PROTOCOL", retryable: false });
      return { data: [], task_id: taskId, progress: extractTaskProgress(submitted) };
    },
  };

  const openAiVideos = {
    async fetchModels({ provider, options, fetch }) {
      const result = await getJson(fetch, joinProtocolUrl(providerBaseUrl(provider), "/v1/models"), provider, { ...options, purpose: "model-discovery" });
      if (!Array.isArray(result?.data)) {
        throw Object.assign(new Error("视频服务模型目录格式无效。"), { code: "UPSTREAM_PROTOCOL", retryable: false });
      }
      return result.data.map(item => String(item.id || "")).filter(Boolean);
    },
    async execute({ provider, model, intent, input = {}, params = {}, options = {}, fetch }) {
      if (intent !== "video.generate") throw new Error(`OpenAI Videos 协议不支持 ${intent}。`);
      const baseUrl = providerBaseUrl(provider);
      const upstreamModel = upstreamModelId(model);
      const profile = ImageResolutionRules.videoProfileFor(
        { id: modelId(model), modelId: upstreamModel, modelProtocol: "openai-videos", providerHost: baseUrl },
      );

      if (options.resumeTask) {
        const resume = options.resumeTask;
        const sameModel = resume.modelId === modelId(model)
          || (Array.isArray(model.metadata?.legacyModelIds) && model.metadata.legacyModelIds.includes(resume.modelId));
        if (resume.protocol !== "openai-videos" || resume.providerId !== provider.id || !sameModel
          || resume.baseUrl !== baseUrl || !resume.taskId) {
          throw Object.assign(new Error("原视频任务的 API 配置已变更，请恢复原配置后继续查询。"), { retryable: false });
        }
        const statusData = await getJson(
          fetch,
          joinProtocolUrl(baseUrl, `/v1/videos/${encodeURIComponent(resume.taskId)}`),
          provider,
          options,
        );
        const state = taskState(statusData);
        const progress = extractTaskProgress(statusData);
        if (isFailed(state)) {
          throw Object.assign(new Error(extractTaskErrorMessage(statusData, "视频生成失败。")), {
            code: "UPSTREAM_TASK_FAILED", retryable: false, terminalFailure: true,
            upstreamTaskId: String(resume.taskId || ""),
            baseUrl,
            requestId: String(statusData?.request_id || statusData?.data?.request_id || ""),
          });
        }
        const urls = collectVideoUrls(statusData);
        if (isComplete(state) || (!state && urls.length)) {
          const lastFrameUrl = extractLastFrameUrl(statusData);
          const finalUrls = urls.length
            ? urls
            : [joinProtocolUrl(baseUrl, `/v1/videos/${encodeURIComponent(resume.taskId)}/content`)];
          const apiKey = providerApiKey(provider);
          return {
            data: finalUrls.map(url => ({
              url,
              ...(urls.length ? {} : apiKey ? { headers: { authorization: `Bearer ${apiKey}` } } : {}),
              ...(lastFrameUrl ? { last_frame_url: lastFrameUrl } : {}),
            })),
            task_id: resume.taskId,
            ...(lastFrameUrl ? { lastFrameUrl } : {}),
            progress: { percent: 100, status: "completed" },
          };
        }
        return { data: [], task_id: resume.taskId, progress };
      }

      const { images, videos, audios } = extractVideoInputs(input);
      if (images.length > profile.references.maxImages) {
        throw Object.assign(new Error(`当前模型最多支持 ${profile.references.maxImages} 张参考图，当前已传入 ${images.length} 张。`), { code: "UPSTREAM_PROTOCOL", retryable: false });
      }
      if (videos.length > profile.references.maxVideos) {
        throw Object.assign(new Error(`当前模型最多支持 ${profile.references.maxVideos} 个参考视频，当前已传入 ${videos.length} 个。`), { code: "UPSTREAM_PROTOCOL", retryable: false });
      }
      if (audios.length > profile.references.maxAudios) {
        throw Object.assign(new Error(`当前模型最多支持 ${profile.references.maxAudios} 段参考音频，当前已传入 ${audios.length} 段。`), { code: "UPSTREAM_PROTOCOL", retryable: false });
      }

      const taskType = String(params.omni_reference_task_type || "auto").trim().toLowerCase();
      if ((taskType === "edit" || taskType === "extend") && !videos.length) {
        throw Object.assign(new Error(`「${taskType === "edit" ? "视频编辑" : "视频延长"}」模式至少需要 1 个参考视频。`), { code: "UPSTREAM_PROTOCOL", retryable: false });
      }
      const isT2vMode = String(params.reference_mode || "").toLowerCase() === "t2v";
      const isFirstLastMode = String(params.reference_mode || "").toLowerCase() === "first_last";
      const forceMulti = String(params.reference_mode || "").toLowerCase() === "reference" && images.length > 0;
      const autoRoute = params.auto_route_suffix !== false;
      const resolved = ImageResolutionRules.resolveSeedanceOpenAiVideoModel(upstreamModel, {
        images: isT2vMode ? [] : (forceMulti && images.length <= 2 ? [...images, ...images, ...images] : images),
        videos: isT2vMode ? [] : videos,
        audios: isT2vMode ? [] : audios,
        taskType: isT2vMode ? "auto" : taskType,
        autoRoute,
      });

      if (!autoRoute && resolved.explicitSuffix) {
        const totalRefs = isT2vMode ? 0 : (images.length + videos.length + audios.length);
        if (resolved.explicitSuffix === "t2v" && totalRefs > 0) {
          throw Object.assign(new Error(`所选模型 ${upstreamModel} 为文生视频（-t2v），不支持参考素材；请切换为文生视频模式、选择 -i2v / -multi 模型，或开启「自动匹配任务后缀」。`), { code: "UPSTREAM_PROTOCOL", retryable: false });
        }
        if (resolved.explicitSuffix === "i2v" && (isT2vMode || !images.length || images.length > 2 || videos.length > 0 || audios.length > 0)) {
          throw Object.assign(new Error(`所选模型 ${upstreamModel} 为图生视频/首尾帧（-i2v），仅支持 1–2 张首尾帧图片；文生或多模态请切换对应模型或开启「自动匹配任务后缀」。`), { code: "UPSTREAM_PROTOCOL", retryable: false });
        }
        if (resolved.explicitSuffix === "multi" && (isT2vMode || isFirstLastMode || totalRefs === 0)) {
          throw Object.assign(new Error(`所选模型 ${upstreamModel} 为多模态参考模型（-multi），不支持文生或首尾帧；请开启「自动匹配任务后缀」以自动切换 -t2v / -i2v，或改选全能参考模式。`), { code: "UPSTREAM_PROTOCOL", retryable: false });
        }
      }

      const uploadCache = new Map();
      const imageUrls = [];
      for (const item of images) {
        imageUrls.push(await uploadMediaToOpenAiFiles(fetch, baseUrl, provider, item, "image", options, uploadCache));
      }
      const videoUrls = [];
      for (const item of videos) {
        videoUrls.push(await uploadMediaToOpenAiFiles(fetch, baseUrl, provider, item, "video", options, uploadCache));
      }
      const audioUrls = [];
      for (const item of audios) {
        audioUrls.push(await uploadMediaToOpenAiFiles(fetch, baseUrl, provider, item, "audio", options, uploadCache));
      }

      let ratio = normalizeSeedanceRatio(params.size || params.aspect_ratio || params.aspectRatio, profile.ratios);
      let duration = normalizeSeedanceDuration(params.duration, profile);
      if (taskType === "edit" || taskType === "extend"
        || (resolved.mode === "i2v" && (profile.family === "seedance-2.5-flash" || profile.controls?.lockAdaptiveRatioForI2v || /discount/i.test(resolved.modelId)))) {
        ratio = "adaptive";
      }
      if (taskType === "edit") {
        duration = -1;
      }

      const metadata = {};
      if (params.resolution) {
        const resVal = String(params.resolution).trim().toLowerCase();
        if (profile.resolutions?.length && !profile.resolutions.map(v => v.toLowerCase()).includes(resVal)) {
          throw Object.assign(new Error(`当前模型仅支持分辨率 ${profile.resolutions.join(" / ")}，不支持 ${params.resolution}。`), { code: "UPSTREAM_PROTOCOL", retryable: false });
        }
        metadata.resolution = resVal;
      }
      if (ratio) metadata.ratio = ratio;
      if (typeof params.generate_audio === "boolean") metadata.generate_audio = params.generate_audio;
      if (params.seed !== undefined && params.seed !== "" && Number.isInteger(Number(params.seed))) metadata.seed = Number(params.seed);
      if (params.return_last_frame === true) metadata.return_last_frame = true;
      if (resolved.mode === "multi" && profile.controls.taskTypes.includes(taskType) && taskType !== "auto") {
        metadata.omni_reference_task_type = taskType;
      }
      if (profile.controls.outputFormats.includes(String(params.output_format || "").toLowerCase())) {
        const fmt = String(params.output_format).toLowerCase();
        if (fmt === "mov" && metadata.resolution !== "4k") {
          metadata.output_format = fmt;
        }
      }
      if (!isT2vMode && resolved.mode === "multi" && (imageUrls.length || videoUrls.length || audioUrls.length)) {
        metadata.content = [
          ...imageUrls.map(url => ({ type: "image_url", image_url: { url } })),
          ...videoUrls.map(url => ({ type: "video_url", video_url: { url } })),
          ...audioUrls.map(url => ({ type: "audio_url", audio_url: { url } })),
        ];
      }

      const promptText = normalizePromptReferenceTags(input.prompt, "en");
      const body = {
        model: resolved.modelId,
        ...(promptText ? { prompt: promptText } : {}),
        ...(duration !== undefined ? { seconds: String(duration) } : {}),
        ...(!isT2vMode && resolved.mode === "i2v" && imageUrls.length ? { images: imageUrls.slice(0, 2) } : {}),
        ...(Object.keys(metadata).length ? { metadata } : {}),
      };

      const submitted = await submittedTask(
        provider,
        model,
        "openai-videos",
        options,
        async () => {
          try {
            return await postJson(fetch, joinProtocolUrl(baseUrl, "/v1/videos"), provider, body, options);
          } catch (error) {
            const msg = String(error?.message || error || "请求失败");
            if (!msg.includes(resolved.modelId)) {
              error.message = `提交模型 ${resolved.modelId} 失败：${msg}`;
            }
            throw error;
          }
        },
        taskIdFrom,
        intent,
      );
      const taskId = taskIdFrom(submitted);
      const direct = collectVideoUrls(submitted);
      if (direct.length) return { data: direct.map(url => ({ url })), ...(taskId ? { task_id: taskId } : {}) };
      if (!taskId) throw Object.assign(new Error("视频接口未返回任务编号。"), { code: "UPSTREAM_PROTOCOL", retryable: false });
      return { data: [], task_id: taskId, progress: extractTaskProgress(submitted) };
    },
  };

  function extractAsyncImageData(payload) {
    const primary = uniqueMediaData(payload);
    const seen = new Set(primary.map(item => item?.url || item?.b64_json).filter(Boolean));
    const merged = [...primary];
    for (const url of collectMediaUrls(payload)) {
      if (!url || seen.has(url)) continue;
      seen.add(url);
      merged.push({ url });
    }
    return merged;
  }

  function normalizeAsyncImageAspectRatio(params = {}) {
    const raw = String(params.aspect_ratio || params.aspectRatio || params.size || "").trim().toLowerCase();
    if (!raw) return "";
    if (raw === "auto" || raw === "adaptive") return "auto";
    if (/^\d+:\d+$/.test(raw)) return raw;
    const sizeMatch = raw.match(/^(\d+)x(\d+)$/);
    if (!sizeMatch) return "";
    const width = Number(sizeMatch[1]);
    const height = Number(sizeMatch[2]);
    if (!width || !height) return "";
    const known = {
      "1024x1024": "1:1",
      "1536x1024": "3:2",
      "1024x1536": "2:3",
      "1792x1024": "16:9",
      "1024x1792": "9:16",
      "2048x2048": "1:1",
      "2048x1152": "16:9",
      "1152x2048": "9:16",
    };
    if (known[raw]) return known[raw];
    const gcd = (a, b) => (b === 0 ? a : gcd(b, a % b));
    const divisor = gcd(width, height);
    return `${Math.round(width / divisor)}:${Math.round(height / divisor)}`;
  }

  function normalizeAsyncImageResolution(raw, size, { uppercase = true } = {}) {
    const token = String(raw || "").trim().toLowerCase().replace(/px$/, "");
    let formatted = "";
    if (token === "512" || token === "0.5" || token === "0.5k") formatted = "0.5K";
    else if (token === "1.5" || token === "1.5k") formatted = "1.5K";
    else if (/^(?:1|2|4|8)k?$/.test(token)) formatted = `${token.replace(/k$/, "")}K`;
    else if (token === "auto") formatted = "auto";
    else {
      const derived = imageResolution(raw, size);
      if (derived) formatted = derived.toUpperCase();
    }
    if (!formatted) return "";
    if (formatted === "auto") return "auto";
    return uppercase ? formatted.toUpperCase() : formatted.toLowerCase();
  }

  const openAiAsyncImage = {
    async execute({ provider, model, intent, input = {}, params = {}, options = {}, fetch }) {
      if (intent !== "image.generate" && intent !== "image.edit") {
        throw new Error(`Async image protocol does not support ${intent}.`);
      }
      const baseUrl = providerBaseUrl(provider);
      const upstreamModel = upstreamModelId(model);
      const rawImages = Array.isArray(input.inputImages) && input.inputImages.length
        ? input.inputImages
        : (Array.isArray(input.images) ? input.images : []);
      if (intent === "image.edit" && !rawImages.length && !options.resumeTask) {
        throw Object.assign(new Error("Image edit requires at least one prepared reference image."), { code: "UPSTREAM_PROTOCOL", retryable: false });
      }
      const uploadCache = new Map();
      const imageUrls = [];
      if (!options.resumeTask) {
        for (const item of rawImages) {
          imageUrls.push(await uploadMediaToOpenAiFiles(fetch, baseUrl, provider, item, "image", options, uploadCache));
        }
      }

      const isNanoBananaTopLevel = /(?:zhenzhen-image-nb|nano[-_.]?banana)/i.test(upstreamModel)
        && !/layer[-_]?decomposition/i.test(upstreamModel);
      const aspectRatio = normalizeAsyncImageAspectRatio(params);
      const resUpper = normalizeAsyncImageResolution(params.resolution || params.imageSize || params.image_size, params.size, { uppercase: true });
      const resLower = normalizeAsyncImageResolution(params.resolution || params.imageSize || params.image_size, params.size, { uppercase: false });

      let body;
      if (isNanoBananaTopLevel) {
        body = {
          model: upstreamModel,
          prompt: String(input.prompt || ""),
          ...(imageUrls.length ? { images: imageUrls } : {}),
          ...(aspectRatio ? { aspect_ratio: aspectRatio } : {}),
          ...(resUpper ? { resolution: resUpper } : {}),
          ...(params.background ? { background: String(params.background).trim() } : {}),
        };
      } else {
        const metadata = {
          ...(params.metadata && typeof params.metadata === "object" && !Array.isArray(params.metadata) ? params.metadata : {}),
        };
        if (resLower && metadata.resolution === undefined) metadata.resolution = resLower;
        if (aspectRatio && aspectRatio !== "auto" && metadata.aspect_ratio === undefined) metadata.aspect_ratio = aspectRatio;
        if (params.output_format && metadata.output_format === undefined) metadata.output_format = String(params.output_format).trim().toLowerCase();
        if (params.background && metadata.background === undefined) metadata.background = String(params.background).trim();
        body = {
          model: upstreamModel,
          ...(String(input.prompt || "") ? { prompt: String(input.prompt || "") } : {}),
          ...(imageUrls.length ? { images: imageUrls } : {}),
          ...(Object.keys(metadata).length ? { metadata } : {}),
        };
      }

      const submitted = await submittedTask(
        provider,
        model,
        "openai-async-image",
        options,
        () => postJson(fetch, joinProtocolUrl(baseUrl, "/v1/image/generations"), provider, body, options),
        taskIdFrom,
        intent,
      );
      const taskId = taskIdFrom(submitted);
      const direct = extractAsyncImageData(submitted);
      if (direct.length) return { data: direct, ...(taskId ? { task_id: taskId } : {}) };
      if (!taskId) throw Object.assign(new Error("异步生图接口未返回任务编号。"), { code: "UPSTREAM_PROTOCOL", retryable: false });
      const completed = await waitForSubmittedTask({
        wait,
        maxPolls,
        signal: options.signal,
        read: () => getJson(fetch, joinProtocolUrl(baseUrl, `/v1/image/generations/${encodeURIComponent(taskId)}`), provider, options),
      });
      const data = extractAsyncImageData(completed);
      if (!data.length) throw Object.assign(new Error("异步生图任务已完成，但未返回图片结果。"), { code: "UPSTREAM_PROTOCOL", retryable: false });
      return { data, task_id: taskId };
    },
  };

  const smartVideoAdapter = {
    async execute(request) {
      const runtime = ImageResolutionRules.detectVideoProtocolRuntime({
        id: modelId(request.model),
        modelId: upstreamModelId(request.model),
        providerHost: providerBaseUrl(request.provider),
      });
      if (runtime === "apimart-video") return apimartVideo.execute(request);
      return openAiVideos.execute(request);
    },
  };

  return Object.freeze({
    apimart,
    "openai-async-image": openAiAsyncImage,
    "apimart-video": apimartVideo,
    "openai-videos": openAiVideos,
    "image-relay": imageRelay,
    comfyui,
    runninghub: generic,
    "video-adapter": smartVideoAdapter,
    "audio-adapter": audio,
    "jimeng-cli": jimengCli,
  });
}

module.exports = {
  collectMediaUrls,
  createMediaProtocolAdapters,
  mappedImageProtocolKey,
};
