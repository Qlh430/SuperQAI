(function exposeImageResolutionRules(root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.ImageResolutionRules = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function createImageResolutionRules() {
  "use strict";

  const OPENAI_MIN_PIXELS = 655360;
  const OPENAI_MAX_PIXELS = 8294400;
  const OPENAI_MAX_EDGE = 3840;
  const OPENAI_LEVELS = ["1", "2", "4"];
  const GOOGLE_LEVELS = {
    "gemini-3.1-flash-image": ["512", "1", "2", "4"],
    "gemini-3-pro-image": ["1", "2", "4"],
    "gemini-2.5-flash-image": ["1"],
    "gemini-3.1-flash-lite-image": ["1"],
  };
  const GOOGLE_RATIOS = {
    "gemini-3.1-flash-image": ["1:1", "1:4", "1:8", "2:3", "3:2", "3:4", "4:1", "4:3", "4:5", "5:4", "8:1", "9:16", "16:9", "21:9"],
    default: ["1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9"],
  };
  const RESOLUTION_ORDER = ["512", "1", "2", "4", "8"];
  // Dreamina takes a ratio plus a quality flag. Its own ratios and its
  // per-model quality ladders are narrower than the generic OpenAI ladder, so
  // they are modelled explicitly instead of being validated as pixel sizes.
  const JIMENG_RATIOS = ["21:9", "16:9", "3:2", "4:3", "1:1", "3:4", "2:3", "9:16"];
  // Dreamina is the video transport AI OS ships with today, and its CLI
  // validates the quality flag and the duration range per model, so the ladders
  // live beside the image ladder instead of being guessed by each caller.
  const JIMENG_VIDEO_RATIOS = ["1:1", "3:4", "16:9", "4:3", "9:16", "21:9"];
  const JIMENG_VIDEO_LADDERS = {
    "seedance2.5": { resolutions: ["480p", "720p", "1080p"], minDuration: 4, maxDuration: 30 },
    "seedance2.0_vip": { resolutions: ["720p", "1080p", "4k"], minDuration: 4, maxDuration: 15 },
    "seedance2.0fast_vip": { resolutions: ["720p", "1080p", "4k"], minDuration: 4, maxDuration: 15 },
  };
  const JIMENG_VIDEO_DEFAULT_LADDER = { resolutions: ["720p"], minDuration: 4, maxDuration: 15 };
  // image2video narrows the duration window for the two legacy models, so a
  // first frame changes the allowed range for them and only for them.
  const JIMENG_VIDEO_REFERENCE_DURATIONS = {
    "seedance1.0fast": { minDuration: 5, maxDuration: 10 },
    "seedance1.5pro": { minDuration: 5, maxDuration: 12 },
  };
  const JIMENG_LEVELS = {
    "jimeng-3": ["1", "2"],
    "jimeng-5": ["2", "4"],
    "jimeng-5-pro": ["1", "2", "4"],
  };

  function normalizeFamily(value) {
    const raw = String(value || "").trim().toLowerCase();
    if (raw.includes("gpt-image-2")) return "gpt-image-2";
    if (raw.includes("3.1-flash-lite") || raw.includes("flash-lite-image")) return "gemini-3.1-flash-lite-image";
    if (raw.includes("3-pro") || raw.includes("3 pro") || raw.includes("nano-banana-pro")) return "gemini-3-pro-image";
    if (raw.includes("2.5") || raw === "nano-banana") return "gemini-2.5-flash-image";
    if (raw.includes("3.1") || raw.includes("nano-banana-2")) return "gemini-3.1-flash-image";
    return raw;
  }

  function normalizeJimengFamily(value) {
    const raw = String(value || "").trim().toLowerCase();
    if (!raw) return "jimeng-5";
    if (raw.includes("pro")) return "jimeng-5-pro";
    const match = raw.match(/(\d+)\s*\.\s*(\d+)/);
    const major = match ? Number(match[1]) : 5;
    return major <= 3 ? "jimeng-3" : "jimeng-5";
  }

  function jimengLevelsFor(value) {
    return JIMENG_LEVELS[normalizeJimengFamily(value)] || JIMENG_LEVELS["jimeng-5"];
  }

  function jimengLevelLabel(level, value) {
    if (level === "1" && normalizeJimengFamily(value) === "jimeng-5-pro") return "1.5K";
    return level === "512" ? "512" : `${level}K`;
  }

  function closestJimengRatio(value) {
    const raw = String(value || "").trim().toLowerCase().replace(/\s+/g, "");
    if (!raw || raw === "auto") return "16:9";
    if (JIMENG_RATIOS.includes(raw)) return raw;
    const dimensions = parseRatio(raw) || parsePixelSize(raw);
    if (!dimensions) return "16:9";
    const target = dimensions.width / dimensions.height;
    return JIMENG_RATIOS.reduce((best, candidate) => {
      const [width, height] = candidate.split(":").map(Number);
      const [bestWidth, bestHeight] = best.split(":").map(Number);
      return Math.abs(Math.log(target / (width / height))) < Math.abs(Math.log(target / (bestWidth / bestHeight)))
        ? candidate
        : best;
    }, "16:9");
  }

  function jimengVideoLadder(modelId) {
    return JIMENG_VIDEO_LADDERS[String(modelId || "").trim().toLowerCase()] || JIMENG_VIDEO_DEFAULT_LADDER;
  }

  function isJimengVideoModel(modelId) {
    return /^seedance/i.test(String(modelId || "").trim());
  }

  // seedance2.5 refuses an explicit ratio once a reference frame is attached, so
  // the ratio control has to disappear for that combination instead of sending a
  // flag the CLI rejects.
  function jimengOmitsRatio(modelId, hasReference) {
    return Boolean(hasReference) && /^seedance2\.5$/i.test(String(modelId || "").trim());
  }

  function videoResolutionsFor(modelId, options = {}) {
    if (String(options.platform || "jimeng").trim().toLowerCase() !== "jimeng") return [];
    return [...jimengVideoLadder(modelId).resolutions];
  }

  function videoDurationRangeFor(modelId, options = {}) {
    if (String(options.platform || "jimeng").trim().toLowerCase() !== "jimeng") return null;
    if (options.hasReference) {
      const narrowed = JIMENG_VIDEO_REFERENCE_DURATIONS[String(modelId || "").trim().toLowerCase()];
      if (narrowed) return { min: narrowed.minDuration, max: narrowed.maxDuration };
    }
    const ladder = jimengVideoLadder(modelId);
    return { min: ladder.minDuration, max: ladder.maxDuration };
  }

  function videoRatiosFor(modelId, options = {}) {
    if (String(options.platform || "jimeng").trim().toLowerCase() !== "jimeng") return [];
    if (jimengOmitsRatio(modelId, options.hasReference)) return [];
    return [...JIMENG_VIDEO_RATIOS];
  }

  const SEEDANCE_VIDEO_RATIOS = ["adaptive", "16:9", "9:16", "1:1", "4:3", "3:4", "21:9"];
  const SEEDANCE_SUFFIX_RE = /^((?:doubao-)?seedance[-_]?2\.(?:0|5|6)(?:-global)?-(?:standard|fast|mini|pro|flash|discount))-(t2v|i2v|multi)$/i;

  function detectVideoProtocolRuntime(model = {}) {
    const raw = String(
      model?.modelProtocolRuntime
      || model?.modelProtocol
      || model?.protocol
      || model?.providerProtocol
      || "",
    ).trim().toLowerCase();
    if (raw === "cli:jimeng" || String(model?.platform || "").trim().toLowerCase() === "jimeng") return "cli:jimeng";
    if (raw === "apimart-video" || raw === "apimart") return "apimart-video";
    if (raw === "openai-videos") return "openai-videos";
    let host = "";
    try {
      const url = String(model?.providerHost || model?.baseUrl || "").trim();
      host = /^https?:\/\//i.test(url) ? new URL(url).hostname.toLowerCase() : url.toLowerCase();
    } catch {}
    if (host === "apimart.ai" || host.endsWith(".apimart.ai") || host === "apib.ai" || host.endsWith(".apib.ai")) {
      return "apimart-video";
    }
    if (host === "seedance.nz" || host.endsWith(".seedance.nz") || host === "zzai.app" || host.endsWith(".zzai.app")
      || host === "openzhenzhen.com" || host.endsWith(".openzhenzhen.com")
      || SEEDANCE_SUFFIX_RE.test(String(model?.modelId || model?.id || "").trim())) {
      return "openai-videos";
    }
    return raw || "openai-videos";
  }

  function detectSeedanceTier(modelId) {
    const id = String(modelId || "").trim().toLowerCase();
    if (/seedance[-_]?2[._-]?5/.test(id)) {
      return /flash/.test(id) ? "seedance-2.5-flash" : "seedance-2.5";
    }
    if (/seedance[-_]?2[._-]?0/.test(id)) {
      if (/mini/.test(id)) return "seedance-2.0-mini";
      if (/fast/.test(id)) return "seedance-2.0-fast";
      return "seedance-2.0";
    }
    return "";
  }

  function resolveSeedanceOpenAiVideoModel(modelId, { images = [], videos = [], audios = [], taskType = "auto", autoRoute = true } = {}) {
    const rawId = String(modelId || "").trim();
    const match = rawId.match(SEEDANCE_SUFFIX_RE);
    const imgCount = Array.isArray(images) ? images.length : Number(images) || 0;
    const vidCount = Array.isArray(videos) ? videos.length : Number(videos) || 0;
    const audCount = Array.isArray(audios) ? audios.length : Number(audios) || 0;
    const normalizedTask = String(taskType || "auto").trim().toLowerCase();
    if (!match) {
      const explicitMulti = /-multi$/i.test(rawId);
      const mode = (explicitMulti && (imgCount > 0 || vidCount > 0 || audCount > 0))
        || vidCount > 0 || audCount > 0 || imgCount > 2 || (normalizedTask && normalizedTask !== "auto")
        ? "multi"
        : imgCount > 0 ? "i2v" : "t2v";
      return { modelId: rawId, mode, routed: false, explicitSuffix: explicitMulti ? "multi" : "" };
    }
    const prefix = match[1];
    const explicitSuffix = match[2].toLowerCase();
    const desiredMode = vidCount > 0 || audCount > 0 || imgCount > 2 || (normalizedTask && normalizedTask !== "auto")
      ? "multi"
      : imgCount > 0 ? "i2v" : "t2v";
    if (autoRoute !== false) {
      return {
        modelId: `${prefix}-${desiredMode}`,
        mode: desiredMode,
        routed: desiredMode !== explicitSuffix,
        explicitSuffix,
      };
    }
    return {
      modelId: rawId,
      mode: explicitSuffix,
      routed: false,
      explicitSuffix,
    };
  }

  function videoProfileFor(model = {}, options = {}) {
    const source = typeof model === "string" ? { id: model, modelId: model } : (model || {});
    const modelId = String(source.modelId || source.id || source.model || "").trim();
    const runtimeProtocol = detectVideoProtocolRuntime({ ...source, ...(options || {}) });
    if (runtimeProtocol === "cli:jimeng") {
      const hasRef = Boolean(options.hasReference);
      const ladder = videoDurationRangeFor(modelId, { platform: "jimeng", hasReference: hasRef }) || { min: 4, max: 15 };
      return {
        family: "jimeng",
        runtimeProtocol: "cli:jimeng",
        platform: "jimeng",
        resolutions: videoResolutionsFor(modelId, { platform: "jimeng" }),
        defaultResolution: videoResolutionsFor(modelId, { platform: "jimeng" })[0] || "720p",
        ratios: videoRatiosFor(modelId, { platform: "jimeng", hasReference: hasRef }),
        defaultRatio: "16:9",
        duration: { min: ladder.min, max: ladder.max, default: ladder.min, supportsAuto: false },
        references: { maxImages: 1, maxVideos: 0, maxAudios: 0, supportsFirstLastFrame: false, supportsAudioOnly: false },
        controls: {
          generateAudio: false,
          taskTypes: [],
          outputFormats: [],
          seed: false,
          returnLastFrame: false,
          watermark: false,
          webSearch: false,
          supportsAutoSuffixRouting: false,
          localMediaUpload: "local-cli",
        },
      };
    }
    const seedanceTier = detectSeedanceTier(modelId);
    const isApimart = runtimeProtocol === "apimart-video";
    const isOpenAiVideos = runtimeProtocol === "openai-videos";
    const hasSuffix = SEEDANCE_SUFFIX_RE.test(modelId);
    if (seedanceTier) {
      const is25 = seedanceTier.startsWith("seedance-2.5");
      const is25Flash = seedanceTier === "seedance-2.5-flash";
      const is20Standard = seedanceTier === "seedance-2.0";
      const isDiscount = /discount/i.test(modelId);
      let resolutions;
      if (is25Flash) {
        resolutions = ["480p", "720p"];
      } else if (isDiscount) {
        resolutions = ["480p", "720p", "1080p", "2k", "4k"];
      } else if (is25) {
        resolutions = isOpenAiVideos
          ? ["480p", "720p", "1080p", "2k", "4k", "native1080p"]
          : ["480p", "720p", "1080p", "4k"];
      } else if (isOpenAiVideos) {
        resolutions = is20Standard
          ? ["480p", "720p", "1080p", "2k", "4k", "native1080p", "native4k"]
          : ["480p", "720p", "1080p", "2k", "4k"];
      } else {
        resolutions = is20Standard ? ["480p", "720p", "1080p", "4k"] : ["480p", "720p"];
      }
      const references = is25Flash
        ? { maxImages: 10, maxVideos: 5, maxAudios: 5, supportsFirstLastFrame: true, supportsAudioOnly: true }
        : is25
          ? { maxImages: 30, maxVideos: 10, maxAudios: 10, supportsFirstLastFrame: true, supportsAudioOnly: true }
          : { maxImages: 9, maxVideos: 3, maxAudios: 3, supportsFirstLastFrame: true, supportsAudioOnly: false };
      return {
        family: is25Flash ? "seedance-2.5-flash" : is25 ? "seedance-2.5" : "seedance-2.0",
        tier: seedanceTier,
        runtimeProtocol,
        platform: isApimart ? "apimart" : "seedance",
        resolutions,
        defaultResolution: "720p",
        ratios: [...SEEDANCE_VIDEO_RATIOS],
        defaultRatio: "16:9",
        duration: { min: 4, max: is25 ? 30 : 15, default: 5, supportsAuto: true },
        references,
        controls: {
          generateAudio: true,
          taskTypes: is25 ? ["auto", "reference", "edit", "extend"] : [],
          outputFormats: is25 ? ["mp4", "mov"] : [],
          seed: true,
          returnLastFrame: true,
          watermark: isApimart,
          webSearch: isApimart,
          supportsAutoSuffixRouting: isOpenAiVideos && hasSuffix,
          lockAdaptiveRatioForI2v: Boolean(is25Flash || isDiscount),
          localMediaUpload: "auto",
        },
      };
    }
    return {
      family: "generic-video",
      runtimeProtocol,
      platform: isApimart ? "apimart" : "api",
      resolutions: Array.isArray(source.resolutions) && source.resolutions.length ? [...source.resolutions] : ["480p", "720p", "1080p"],
      defaultResolution: "720p",
      ratios: Array.isArray(source.ratios) && source.ratios.length ? [...source.ratios] : ["adaptive", "16:9", "9:16", "1:1", "4:3", "3:4"],
      defaultRatio: "16:9",
      duration: { min: 4, max: 15, default: 5, supportsAuto: false },
      references: { maxImages: 2, maxVideos: 0, maxAudios: 0, supportsFirstLastFrame: true, supportsAudioOnly: false },
      controls: {
        generateAudio: false,
        taskTypes: [],
        outputFormats: [],
        seed: true,
        returnLastFrame: false,
        watermark: false,
        webSearch: false,
        supportsAutoSuffixRouting: false,
        localMediaUpload: isOpenAiVideos ? "auto" : "image-only",
      },
    };
  }

  function getJimengCompatibility(input, choice, configured) {
    const family = normalizeJimengFamily(input.family || input.modelId || "");
    const levels = jimengLevelsFor(family);
    const level = choice.level;
    if (level !== "auto" && !levels.includes(level)) {
      const scope = family === "jimeng-3" ? "即梦 3.x" : family === "jimeng-5-pro" ? "即梦 5.0 Pro" : "即梦 4.x / 5.0";
      return unsupportedResult(level, `${scope} 只支持 ${levels.map((item) => jimengLevelLabel(item, family)).join(" / ")}`);
    }
    if (level !== "auto" && !configured.includes(level)) {
      return unsupportedResult(level, `${jimengLevelLabel(level, family)} 未在此 API 接入中启用`);
    }
    return {
      supported: true,
      requestedSize: closestJimengRatio(input.ratio),
      level,
      reason: "",
      alternative: null,
      parameterMode: "ratio-resolution",
    };
  }

  function normalizeResolutionLevel(value) {
    const raw = String(value || "").trim().toLowerCase().replace(/px$/, "").replace(/k$/, "");
    if (raw === "auto") return "auto";
    if (raw === "0.5" || raw === "512") return "512";
    if (RESOLUTION_ORDER.includes(raw)) return raw;
    return "";
  }

  function parseResolutionChoice(value) {
    const raw = String(value || "").trim().toLowerCase();
    const exact = raw.match(/^exact:(\d{2,5})x(\d{2,5})$/);
    if (exact) {
      const exactSize = `${Number(exact[1])}x${Number(exact[2])}`;
      return { type: "exact", value: `exact:${exactSize}`, level: "4", exactSize };
    }
    const level = normalizeResolutionLevel(raw);
    return {
      type: level === "auto" ? "auto" : "standard",
      value: level,
      level,
      exactSize: "",
    };
  }

  function parseRatio(value) {
    const raw = String(value || "").trim().toLowerCase();
    const ratio = raw.match(/^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/);
    if (ratio) {
      const width = Number(ratio[1]);
      const height = Number(ratio[2]);
      if (width > 0 && height > 0) return { width, height, label: `${ratio[1]}:${ratio[2]}` };
    }
    return null;
  }

  function parsePixelSize(value) {
    const match = String(value || "").trim().toLowerCase().match(/^(\d{2,5})x(\d{2,5})$/);
    if (!match) return null;
    return { width: Number(match[1]), height: Number(match[2]) };
  }

  function normalizeImageParameterProfile(profile) {
    if (!profile || !["ratio-resolution", "fixed-size", "custom-size"].includes(profile.mode)) return null;
    const ratios = Array.isArray(profile.ratios)
      ? [...new Set(profile.ratios.filter(value => typeof value === "string" && (value === "auto" || parseRatio(value))))]
      : [];
    const sizes = Array.isArray(profile.sizes)
      ? [...new Set(profile.sizes.filter(value => typeof value === "string" && (value === "auto" || parsePixelSize(value))))]
      : [];
    const resolutions = Array.isArray(profile.resolutions)
      ? [...new Set(profile.resolutions.map(normalizeResolutionLevel).filter(level => RESOLUTION_ORDER.includes(level)))]
      : [];
    const options = profile.mode === "ratio-resolution" ? ratios : sizes;
    if (profile.mode === "ratio-resolution" && (!ratios.length || !resolutions.length)) return null;
    if (profile.mode === "fixed-size" && !sizes.length) return null;
    const requestedDefault = normalizeResolutionLevel(profile.defaultResolution);
    const maxReferenceImages = Number(profile.maxReferenceImages || 0);
    return {
      mode: profile.mode,
      ratios,
      sizes,
      resolutions: profile.mode === "ratio-resolution" ? resolutions : [],
      defaultSize: options.includes(profile.defaultSize) ? profile.defaultSize : options[0] || "custom",
      defaultResolution: resolutions.includes(requestedDefault) ? requestedDefault : resolutions[0] || "",
      ...(Number.isInteger(maxReferenceImages) && maxReferenceImages > 0 ? { maxReferenceImages } : {}),
    };
  }

  const LEGACY_PIXEL_PRESETS = {
    "1024x1024": ["1:1", "1"], "1536x1024": ["3:2", "1"], "1024x1536": ["2:3", "1"],
    "2048x2048": ["1:1", "2"], "2048x1152": ["16:9", "2"], "1152x2048": ["9:16", "2"],
    "3840x2160": ["16:9", "4"], "2160x3840": ["9:16", "4"],
  };

  function normalizeImageParameters(profile, size, resolution) {
    const raw = String(size || "").trim().toLowerCase();
    const labeled = raw.match(/^(1|2|4|8)k\s+(\d+:\d+)$/);
    const legacy = LEGACY_PIXEL_PRESETS[raw] || (labeled ? [labeled[2], labeled[1]] : null);
    const ratio = legacy?.[0] || raw || profile.defaultSize;
    const supplied = String(resolution || "").trim().toLowerCase();
    const explicit = normalizeResolutionLevel(supplied);
    const chosen = explicit && explicit !== "auto" ? explicit : legacy?.[1] || profile.defaultResolution;
    const conflict = legacy && explicit && explicit !== "auto" && explicit !== legacy[1];
    return {
      size: profile.ratios.includes(ratio) ? ratio : "",
      resolution: !conflict && (!supplied || explicit) && profile.resolutions.includes(chosen) ? chosen : "",
    };
  }

  function roundImageEdge(value) {
    return Math.max(16, Math.floor(Number(value || 0) / 16) * 16);
  }

  function getOpenAiStandardDimensions(ratio, level) {
    if (!ratio || !OPENAI_LEVELS.includes(level)) return null;
    const landscape = ratio.width >= ratio.height;
    if (level === "1") {
      const shortEdge = 1024;
      return landscape
        ? { width: roundImageEdge((shortEdge * ratio.width) / ratio.height), height: shortEdge }
        : { width: shortEdge, height: roundImageEdge((shortEdge * ratio.height) / ratio.width) };
    }
    const longEdge = level === "4" ? 3840 : 2048;
    return landscape
      ? { width: longEdge, height: roundImageEdge((longEdge * ratio.height) / ratio.width) }
      : { width: roundImageEdge((longEdge * ratio.width) / ratio.height), height: longEdge };
  }

  function validateOpenAiDimensions(width, height) {
    const w = Number(width);
    const h = Number(height);
    if (!Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0) {
      return { supported: false, reason: "图片宽高必须是正整数" };
    }
    if (w > OPENAI_MAX_EDGE || h > OPENAI_MAX_EDGE) {
      return { supported: false, reason: `OpenAI 图片最长边不能超过 ${OPENAI_MAX_EDGE}px` };
    }
    if (w % 16 !== 0 || h % 16 !== 0) {
      return { supported: false, reason: "OpenAI 图片宽高都必须是 16px 的倍数" };
    }
    if (Math.max(w, h) / Math.min(w, h) > 3) {
      return { supported: false, reason: "OpenAI 图片长短边比例不能超过 3:1" };
    }
    const pixels = w * h;
    if (pixels < OPENAI_MIN_PIXELS) {
      return { supported: false, reason: `OpenAI 图片总像素不能少于 ${OPENAI_MIN_PIXELS.toLocaleString("en-US")}` };
    }
    if (pixels > OPENAI_MAX_PIXELS) {
      return { supported: false, reason: `OpenAI 图片总像素不能超过 ${OPENAI_MAX_PIXELS.toLocaleString("en-US")}` };
    }
    return { supported: true, reason: "" };
  }

  function getOpenAiAlternative(ratio, dimensions) {
    if (!ratio || !dimensions) return null;
    const scale = Math.min(
      1,
      OPENAI_MAX_EDGE / Math.max(dimensions.width, dimensions.height),
      Math.sqrt(OPENAI_MAX_PIXELS / (dimensions.width * dimensions.height)),
    );
    if (!(scale < 1)) return null;
    const width = roundImageEdge(dimensions.width * scale);
    const height = roundImageEdge(dimensions.height * scale);
    if (!validateOpenAiDimensions(width, height).supported) return null;
    const exactSize = `${width}x${height}`;
    const square = ratio.width === ratio.height;
    return {
      value: `exact:${exactSize}`,
      exactSize,
      label: square ? `最大方图 ${width}×${height}` : `最大兼容尺寸 ${width}×${height}`,
    };
  }

  function normalizeConfiguredResolutions(values) {
    const source = Array.isArray(values) && values.length ? values : OPENAI_LEVELS;
    return [...new Set(source.map(normalizeResolutionLevel).filter((item) => RESOLUTION_ORDER.includes(item)))]
      .sort((a, b) => RESOLUTION_ORDER.indexOf(a) - RESOLUTION_ORDER.indexOf(b));
  }

  function unsupportedResult(level, reason, alternative = null) {
    return { supported: false, requestedSize: null, level, reason, alternative };
  }

  function usesRatioResolutionTransport(input = {}) {
    const protocol = String(input.providerProtocol || "").trim().toLowerCase();
    const host = String(input.providerHost || "").trim().toLowerCase();
    // Dreamina is the third transport that takes a ratio plus a quality flag
    // instead of pixel dimensions.
    return ["apimart", "apimart-image", "cli:jimeng"].includes(protocol) || ["api.apimart.ai", "apib.ai"].includes(host);
  }

  function getRatioResolutionCompatibility(input, choice, configured) {
    const level = choice.level;
    if (level !== "auto" && !configured.includes(level)) {
      return unsupportedResult(level, `${formatResolutionLabel(level)} 未在此 API 接入中启用`);
    }
    const rawRatio = String(input.ratio || "auto").trim().toLowerCase();
    if (rawRatio !== "auto" && !parseRatio(rawRatio) && !parsePixelSize(rawRatio) && choice.type !== "exact") {
      return unsupportedResult(level, "无法识别当前图片比例");
    }
    return {
      supported: true,
      requestedSize: choice.exactSize || rawRatio || "auto",
      level,
      reason: "",
      alternative: null,
      parameterMode: "ratio-resolution",
    };
  }

  function getOpenAiCompatibility(input, choice, configured) {
    const level = choice.level;
    if (level !== "auto" && !configured.includes(level)) {
      return unsupportedResult(level, `${formatResolutionLabel(level)} 未在此 API 接入中启用`);
    }
    if (choice.type === "exact") {
      const dimensions = parsePixelSize(choice.exactSize);
      const validation = validateOpenAiDimensions(dimensions?.width, dimensions?.height);
      return validation.supported
        ? { supported: true, requestedSize: choice.exactSize, level, reason: "", alternative: null }
        : unsupportedResult(level, validation.reason);
    }

    const rawRatio = String(input.ratio || "auto").trim().toLowerCase();
    const pixelSize = parsePixelSize(rawRatio);
    if (pixelSize) {
      const validation = validateOpenAiDimensions(pixelSize.width, pixelSize.height);
      return validation.supported
        ? { supported: true, requestedSize: `${pixelSize.width}x${pixelSize.height}`, level, reason: "", alternative: null }
        : unsupportedResult(level, validation.reason);
    }

    if (rawRatio === "auto" || !rawRatio) {
      if (choice.type === "auto") {
        return { supported: true, requestedSize: "auto", level: "auto", reason: "", alternative: null };
      }
      return unsupportedResult(level, "OpenAI Auto 无法保证具体输出档位，请选择“自动尺寸”");
    }
    const ratio = parseRatio(rawRatio);
    if (!ratio) return unsupportedResult(level, "无法识别当前图片比例");
    const dimensions = getOpenAiStandardDimensions(ratio, level);
    const validation = validateOpenAiDimensions(dimensions?.width, dimensions?.height);
    if (validation.supported) {
      return {
        supported: true,
        requestedSize: `${dimensions.width}x${dimensions.height}`,
        level,
        reason: "",
        alternative: null,
      };
    }
    const alternative = level === "4" ? getOpenAiAlternative(ratio, dimensions) : null;
    const reason = alternative
      ? `OpenAI ${ratio.label} 无法生成标准 4K；请选择建议的精确尺寸或切换兼容画幅`
      : validation.reason;
    return unsupportedResult(level, reason, alternative);
  }

  function getGoogleCompatibility(input, choice, configured) {
    const level = choice.level;
    const family = normalizeFamily(input.family) || "gemini-3.1-flash-image";
    if (!configured.includes(level)) {
      return unsupportedResult(level, `${formatResolutionLabel(level)} 未在此 API 接入中启用`);
    }
    const supportedLevels = GOOGLE_LEVELS[family] || ["1"];
    if (!supportedLevels.includes(level)) {
      const available = supportedLevels.map(formatResolutionLabel).join(" / ");
      return unsupportedResult(level, `该模型仅支持 ${available}`);
    }
    const rawRatio = String(input.ratio || "auto").trim().toLowerCase();
    if (rawRatio !== "auto") {
      const ratios = GOOGLE_RATIOS[family] || GOOGLE_RATIOS.default;
      if (!ratios.includes(rawRatio)) {
        return unsupportedResult(level, `该模型不支持 ${rawRatio} 画幅`);
      }
    }
    return {
      supported: true,
      requestedSize: level === "512" ? "512" : `${level}K`,
      level,
      reason: "",
      alternative: null,
    };
  }

  function getCompatibility(input = {}) {
    const profile = input.imageParameters;
    if (profile?.mode === "ratio-resolution") {
      const { size, resolution } = normalizeImageParameters(profile, input.ratio, input.resolution);
      if (!size) return unsupportedResult("", "当前模型不支持此画幅，请重新选择比例。");
      if (!resolution) return unsupportedResult("", "当前分辨率与旧尺寸冲突或已不可用，请重新选择分辨率。");
      return { supported: true, requestedSize: size, level: resolution, reason: "", alternative: null, parameterMode: profile.mode };
    }
    if (profile?.mode === "fixed-size" || profile?.mode === "custom-size") {
      const size = String(input.ratio || profile.defaultSize).trim().toLowerCase();
      const pixels = parsePixelSize(size);
      if (!profile.sizes.includes(size) && (profile.mode !== "custom-size" || !validateOpenAiDimensions(pixels?.width, pixels?.height).supported)) {
        return unsupportedResult("", "当前模型不支持此像素尺寸，请检查宽高及总像素。");
      }
      return { supported: true, requestedSize: size, level: "auto", reason: "", alternative: null, parameterMode: profile.mode };
    }
    const platform = String(input.platform || "").trim().toLowerCase();
    const choice = parseResolutionChoice(input.resolution || "1");
    const configured = normalizeConfiguredResolutions(input.configuredResolutions);
    if (!choice.value) return unsupportedResult("", "无法识别当前分辨率");
    if (["openai", "google", "apimart"].includes(platform) && (usesRatioResolutionTransport(input) || input.resolutionsExplicit)) {
      return getRatioResolutionCompatibility(input, choice, configured);
    }
    if (platform === "openai") return getOpenAiCompatibility(input, choice, configured);
    if (platform === "google") return getGoogleCompatibility(input, choice, configured);
    if (platform === "jimeng") return getJimengCompatibility(input, choice, configured);
    if (choice.type !== "auto" && choice.type !== "exact" && !configured.includes(choice.level)) {
      return unsupportedResult(choice.level, `${formatResolutionLabel(choice.level)} 未在此 API 接入中启用`);
    }
    return {
      supported: true,
      requestedSize: choice.exactSize || String(input.ratio || "auto"),
      level: choice.level,
      reason: "",
      alternative: null,
    };
  }

  function formatResolutionLabel(value) {
    const level = normalizeResolutionLevel(value);
    if (level === "auto") return "自动尺寸";
    return level === "512" ? "512" : `${level}K`;
  }

  function getDisabledChoiceLabel(platform, family, ratio, level, reason) {
    const base = formatResolutionLabel(level);
    if (platform === "openai" && ratio && ratio !== "auto") return `${base}（${ratio} 不支持）`;
    if (platform === "google") {
      const supported = GOOGLE_LEVELS[family] || ["1"];
      if (supported.length === 1) return `${base}（该模型仅支持 ${formatResolutionLabel(supported[0])}）`;
      if (reason.includes("画幅")) return `${base}（${ratio} 不支持）`;
    }
    return `${base}（不可用）`;
  }

  function getResolutionChoices(input = {}) {
    if (input.imageParameters?.mode === "ratio-resolution") {
      return input.imageParameters.resolutions.map(level => ({
        value: level, label: formatResolutionLabel(level), level, disabled: false, reason: "",
      }));
    }
    const platform = String(input.platform || "").trim().toLowerCase();
    const family = normalizeFamily(input.family) || (platform === "google" ? "gemini-3.1-flash-image" : "");
    const ratio = String(input.ratio || "auto").trim().toLowerCase();
    const configured = normalizeConfiguredResolutions(input.configuredResolutions);
    const choices = [];

    if (platform === "openai" && ratio === "auto") {
      choices.push({ value: "auto", label: "自动尺寸", disabled: false, reason: "", level: "auto" });
    }

    for (const level of configured) {
      const compatibility = getCompatibility({
        ...input,
        platform,
        family,
        ratio,
        resolution: level,
        configuredResolutions: configured,
      });
      const enabledLabel = platform === "jimeng" ? jimengLevelLabel(level, family) : formatResolutionLabel(level);
      choices.push({
        value: level,
        label: compatibility.supported
          ? enabledLabel
          : platform === "jimeng"
            ? `${enabledLabel}（不可用）`
            : getDisabledChoiceLabel(platform, family, ratio, level, compatibility.reason),
        disabled: !compatibility.supported,
        reason: compatibility.reason,
        level,
      });
      if (compatibility.alternative) {
        choices.push({
          value: compatibility.alternative.value,
          label: compatibility.alternative.label,
          disabled: false,
          reason: "",
          level,
          exactSize: compatibility.alternative.exactSize,
        });
      }
    }
    return choices;
  }

  function maxReferenceImagesForModel(modelId = "", modelConfig = null) {
    const declared = Number(
      modelConfig?.maxReferenceImages
      || modelConfig?.imageParameters?.maxReferenceImages
      || 0,
    );
    if (Number.isInteger(declared) && declared > 0) return declared;
    const raw = String(modelId || modelConfig?.modelId || modelConfig?.id || "").trim().toLowerCase();
    if (!raw) return 4;
    if (raw === "midjourney" || raw.includes("midjourney")) return 4;
    if (raw.includes("nano-banana") || raw.includes("gemini") || raw.includes("zhenzhen-image-nb")) return 14;
    if (raw.includes("gpt-image") || raw.includes("qwen-image") || raw.includes("seedream")) return 8;
    return 4;
  }

  return {
    JIMENG_VIDEO_RATIOS,
    SEEDANCE_VIDEO_RATIOS,
    getCompatibility,
    getResolutionChoices,
    normalizeFamily,
    parseResolutionChoice,
    normalizeImageParameterProfile,
    normalizeImageParameters,
    maxReferenceImagesForModel,
    validateOpenAiDimensions,
    videoResolutionsFor,
    videoDurationRangeFor,
    videoRatiosFor,
    videoProfileFor,
    resolveSeedanceOpenAiVideoModel,
    detectVideoProtocolRuntime,
    isJimengVideoModel,
    jimengOmitsRatio,
  };
});
