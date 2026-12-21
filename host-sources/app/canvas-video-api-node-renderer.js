(function initCanvasVideoApiNodeRenderer(root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.CanvasVideoApiNodeRenderer = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function createCanvasVideoApiNodeRenderer() {
  "use strict";

  function normalizeBoolString(value, fallback) {
    if (value === true || value === "true") return "true";
    if (value === false || value === "false") return "false";
    return fallback ? "true" : "false";
  }

  function normalizePrevious(node, options) {
    return {
      prompt: options.prompt ?? node.querySelector(".canvas-api-video-prompt-input")?.value ?? node.dataset.apiVideoPrompt ?? "",
      model: options.model ?? node.dataset.apiVideoModel ?? "",
      ratio: options.ratio ?? node.dataset.apiVideoRatio ?? "",
      resolution: options.resolution ?? node.dataset.apiVideoResolution ?? "",
      duration: options.duration ?? node.dataset.apiVideoDuration ?? "",
      durationAuto: normalizeBoolString(options.durationAuto ?? node.dataset.apiVideoDurationAuto, false),
      audio: normalizeBoolString(options.audio ?? node.dataset.apiVideoAudio, true),
      taskType: options.taskType ?? node.dataset.apiVideoTaskType ?? "auto",
      outputFormat: options.outputFormat ?? node.dataset.apiVideoOutputFormat ?? "mp4",
      seed: options.seed ?? node.dataset.apiVideoSeed ?? "",
      returnLastFrame: normalizeBoolString(options.returnLastFrame ?? node.dataset.apiVideoReturnLastFrame, false),
      watermark: normalizeBoolString(options.watermark ?? node.dataset.apiVideoWatermark, false),
      webSearch: normalizeBoolString(options.webSearch ?? node.dataset.apiVideoWebSearch, false),
      autoRoute: normalizeBoolString(options.autoRoute ?? node.dataset.apiVideoAutoRoute, true),
      imageMode: options.imageMode ?? node.dataset.apiVideoImageMode ?? "first_last",
      genMode: options.genMode ?? node.dataset.apiVideoGenMode ?? "",
      firstFrame: options.firstFrame ?? node.dataset.apiVideoFirstFrame ?? "",
      lastFrame: options.lastFrame ?? node.dataset.apiVideoLastFrame ?? "",
      externalRefs: options.externalRefs ?? node.dataset.apiVideoExternalRefs ?? "",
      taskId: options.taskId ?? node.dataset.apiVideoTaskId ?? "",
    };
  }

  function createToggle(document, labelText, checked, className, onChange) {
    const wrap = document.createElement("label");
    wrap.className = `canvas-api-video-toggle ${className}`;
    const input = document.createElement("input");
    input.type = "checkbox";
    input.checked = Boolean(checked);
    input.addEventListener("change", () => onChange(input.checked));
    const indicator = document.createElement("span");
    indicator.className = "canvas-api-video-toggle-dot";
    indicator.setAttribute("aria-hidden", "true");
    const span = document.createElement("span");
    span.className = "canvas-api-video-toggle-text";
    span.textContent = labelText;
    wrap.append(input, indicator, span);
    return { wrap, input };
  }

  function render(node, options = {}, context = {}) {
    const document = context.document || globalThis.document;
    const {
      CANVAS_GENERATION_FAMILIES,
      createCanvasH3Number,
      createCanvasH3Select,
      createCanvasNodeBar,
      createCanvasPort,
      createCanvasResizeHandle,
      fillCanvasApiVideoModelSelect,
      runCanvasApiVideoNode,
      scheduleCanvasConnectionRender,
      scheduleCanvasSave,
      stopCanvasTextWheel,
      syncCanvasApiVideoControls,
      syncCanvasApiVideoPrompt,
      syncCanvasApiVideoRunButton,
      watchCanvasApiVideoTask,
    } = context;
    if (!document || !createCanvasNodeBar || !createCanvasPort || !createCanvasResizeHandle
      || !CANVAS_GENERATION_FAMILIES || !createCanvasH3Select || !createCanvasH3Number
      || !fillCanvasApiVideoModelSelect || !syncCanvasApiVideoControls
      || !syncCanvasApiVideoPrompt || !syncCanvasApiVideoRunButton) {
      throw new Error("Canvas API video node renderer context is incomplete.");
    }

    const previous = normalizePrevious(node, options);
    node.innerHTML = "";
    node.dataset.apiVideoPrompt = String(previous.prompt || "");
    node.dataset.apiVideoModel = String(previous.model || "");
    node.dataset.apiVideoRatio = String(previous.ratio || "");
    node.dataset.apiVideoResolution = String(previous.resolution || "");
    node.dataset.apiVideoDuration = String(previous.duration || "");
    node.dataset.apiVideoDurationAuto = previous.durationAuto;
    node.dataset.apiVideoAudio = previous.audio;
    node.dataset.apiVideoTaskType = String(previous.taskType || "auto");
    node.dataset.apiVideoOutputFormat = String(previous.outputFormat || "mp4");
    node.dataset.apiVideoSeed = String(previous.seed || "");
    node.dataset.apiVideoReturnLastFrame = previous.returnLastFrame;
    node.dataset.apiVideoWatermark = previous.watermark;
    node.dataset.apiVideoWebSearch = previous.webSearch;
    node.dataset.apiVideoAutoRoute = previous.autoRoute;
    node.dataset.apiVideoImageMode = String(previous.imageMode || "first_last");
    node.dataset.apiVideoGenMode = String(previous.genMode || "");
    node.dataset.apiVideoFirstFrame = typeof previous.firstFrame === "string"
      ? previous.firstFrame
      : (previous.firstFrame && typeof previous.firstFrame === "object" ? JSON.stringify(previous.firstFrame) : "");
    node.dataset.apiVideoLastFrame = typeof previous.lastFrame === "string"
      ? previous.lastFrame
      : (previous.lastFrame && typeof previous.lastFrame === "object" ? JSON.stringify(previous.lastFrame) : "");
    node.dataset.apiVideoExternalRefs = String(previous.externalRefs || "");
    node.dataset.apiVideoTaskId = String(previous.taskId || "");

    const notifyChange = () => {
      syncCanvasApiVideoControls(node);
      globalThis.FloraGeneratorParameters?.sync?.(node);
      globalThis.FloraGeneratorComposer?.sync?.(node);
      scheduleCanvasSave?.();
    };

    const inputPort = createCanvasPort("input");
    const outputPort = createCanvasPort("output");
    const bar = createCanvasNodeBar(CANVAS_GENERATION_FAMILIES.video.label);

    const promptField = document.createElement("label");
    promptField.className = "canvas-h3-field canvas-api-video-prompt";
    const promptCaption = document.createElement("span");
    promptCaption.textContent = "视频描述";
    const prompt = document.createElement("textarea");
    prompt.className = "canvas-api-video-prompt-input";
    prompt.rows = 5;
    prompt.placeholder = "描述镜头、人物、动作与画面节奏；多模态参考可用 @图片1 / @视频1 / @音频1。";
    prompt.value = previous.prompt;
    if (stopCanvasTextWheel) prompt.addEventListener("wheel", stopCanvasTextWheel);
    prompt.addEventListener("input", () => {
      node.dataset.apiVideoPrompt = prompt.value;
      syncCanvasApiVideoControls(node);
      globalThis.FloraGeneratorParameters?.sync?.(node);
      scheduleCanvasSave?.();
    });
    promptField.append(promptCaption, prompt);

    const modelField = document.createElement("div");
    modelField.className = "canvas-h3-field canvas-api-video-model-field";
    const modelCaption = document.createElement("span");
    modelCaption.textContent = "模型";
    const modelSelect = document.createElement("select");
    modelSelect.className = "canvas-api-video-model";
    fillCanvasApiVideoModelSelect(modelSelect, previous.model);
    modelSelect.addEventListener("change", () => {
      node.dataset.apiVideoModel = modelSelect.value;
      notifyChange();
    });
    modelField.append(modelCaption, modelSelect);

    const reference = document.createElement("p");
    reference.className = "canvas-api-video-reference";

    const controls = document.createElement("div");
    controls.className = "canvas-h3-controls canvas-api-video-controls";

    const genModeField = document.createElement("div");
    genModeField.className = "canvas-h3-field canvas-api-video-gen-mode-field";
    const genModeCaption = document.createElement("span");
    genModeCaption.textContent = "生成方式";
    const genModeGrid = document.createElement("div");
    genModeGrid.className = "canvas-api-video-gen-mode-grid";
    genModeGrid.setAttribute("role", "group");
    genModeGrid.setAttribute("aria-label", "生成方式");
    const genModeDefs = [
      { key: "t2v", label: "文生视频" },
      { key: "i2v", label: "图生视频" },
      { key: "first_last", label: "首尾帧" },
      { key: "omni", label: "全能参考", hasQuota: true },
    ];
    for (const def of genModeDefs) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "canvas-api-video-mode-btn";
      btn.dataset.genMode = def.key;
      btn.setAttribute("aria-pressed", "false");
      const title = document.createElement("strong");
      title.textContent = def.label;
      btn.append(title);
      if (def.hasQuota) {
        const quota = document.createElement("small");
        quota.className = "canvas-api-video-omni-quota";
        btn.append(quota);
      }
      btn.addEventListener("click", () => {
        if (btn.disabled) return;
        node.dataset.apiVideoGenMode = def.key;
        if (def.key === "omni") node.dataset.apiVideoImageMode = "reference";
        else if (def.key === "i2v" || def.key === "first_last") node.dataset.apiVideoImageMode = "first_last";
        notifyChange();
      });
      genModeGrid.append(btn);
    }
    genModeField.append(genModeCaption, genModeGrid);

    const modeHint = document.createElement("div");
    modeHint.className = "canvas-h3-field canvas-api-video-mode-hint";
    const modeHintIcon = document.createElement("i");
    modeHintIcon.dataset.lucide = "audio-lines";
    modeHintIcon.setAttribute("aria-hidden", "true");
    const modeHintText = document.createElement("span");
    modeHintText.className = "canvas-api-video-mode-hint-text";
    modeHint.append(modeHintIcon, modeHintText);

    const ratioField = createCanvasH3Select("比例", [], previous.ratio, "apiVideoRatio", node);
    ratioField.classList.add("canvas-api-video-ratio-field");
    const ratioSelect = ratioField.querySelector("select");
    ratioSelect?.classList.add("canvas-api-video-native-select");
    ratioSelect?.addEventListener("change", () => notifyChange());
    const ratioChoices = document.createElement("div");
    ratioChoices.className = "canvas-api-video-ratio-choices";
    ratioField.append(ratioChoices);

    const resolutionField = createCanvasH3Select("清晰度", [], previous.resolution, "apiVideoResolution", node);
    resolutionField.classList.add("canvas-api-video-resolution-field");
    const resolutionSelect = resolutionField.querySelector("select");
    resolutionSelect?.classList.add("canvas-api-video-resolution", "canvas-api-video-native-select");
    resolutionSelect?.addEventListener("change", () => notifyChange());
    const resolutionChoices = document.createElement("div");
    resolutionChoices.className = "canvas-api-video-resolution-choices";
    resolutionField.append(resolutionChoices);

    const durationField = createCanvasH3Number(
      "生成时长", previous.duration || 5, 4, 30, 1, "apiVideoDuration", node,
    );
    durationField.classList.add("canvas-api-video-duration-field");
    const durationLabel = durationField.querySelector("span");
    const durationInput = durationField.querySelector("input");
    durationInput?.classList.add("canvas-api-video-duration-number");
    const durationSlider = document.createElement("input");
    durationSlider.type = "range";
    durationSlider.className = "canvas-api-video-duration-slider";
    durationSlider.min = "4";
    durationSlider.max = "30";
    durationSlider.step = "1";
    durationSlider.value = String(previous.duration || 5);
    durationSlider.setAttribute("aria-label", "生成时长滑块");
    durationSlider.addEventListener("input", () => {
      if (durationInput) durationInput.value = durationSlider.value;
      node.dataset.apiVideoDuration = durationSlider.value;
      globalThis.FloraGeneratorParameters?.sync?.(node);
    });
    durationSlider.addEventListener("change", () => {
      node.dataset.apiVideoDuration = durationSlider.value;
      notifyChange();
    });
    durationInput?.addEventListener("input", () => {
      if (durationInput.value) durationSlider.value = durationInput.value;
      node.dataset.apiVideoDuration = durationInput.value;
    });
    durationInput?.addEventListener("change", () => {
      if (durationInput.value) durationSlider.value = durationInput.value;
      notifyChange();
    });
    const durationUnit = document.createElement("span");
    durationUnit.className = "canvas-api-video-duration-unit";
    durationUnit.textContent = "秒";
    const durationHint = document.createElement("small");
    durationHint.className = "canvas-api-video-duration-hint";
    const durationHeader = document.createElement("div");
    durationHeader.className = "canvas-api-video-field-head";
    if (durationLabel) durationHeader.append(durationLabel);
    durationHeader.append(durationHint);
    const durationAutoToggle = createToggle(
      document,
      "智能时长",
      previous.durationAuto === "true",
      "canvas-api-video-duration-auto",
      (checked) => {
        node.dataset.apiVideoDurationAuto = checked ? "true" : "false";
        notifyChange();
      },
    );
    const durationRow = document.createElement("div");
    durationRow.className = "canvas-api-video-duration-row";
    durationRow.append(durationSlider);
    if (durationInput) durationRow.append(durationInput);
    durationRow.append(durationUnit, durationAutoToggle.wrap);
    durationField.append(durationHeader, durationRow);

    const taskTypeField = createCanvasH3Select(
      "任务模式",
      [
        ["auto", "自动判断"],
        ["reference", "参考生视频"],
        ["edit", "视频编辑"],
        ["extend", "视频延长"],
      ],
      previous.taskType,
      "apiVideoTaskType",
      node,
    );
    taskTypeField.classList.add("canvas-api-video-task-type-field");
    taskTypeField.querySelector("select")?.classList.add("canvas-api-video-task-type");
    taskTypeField.querySelector("select")?.addEventListener("change", () => notifyChange());

    const imageModeField = createCanvasH3Select(
      "图片角色",
      [
        ["first_last", "首尾帧引导"],
        ["reference", "多图参考"],
      ],
      previous.imageMode,
      "apiVideoImageMode",
      node,
    );
    imageModeField.classList.add("canvas-api-video-image-mode-field");
    imageModeField.querySelector("select")?.classList.add("canvas-api-video-image-mode");
    imageModeField.querySelector("select")?.addEventListener("change", () => notifyChange());

    const formatField = createCanvasH3Select(
      "输出格式",
      [
        ["mp4", "MP4"],
        ["mov", "MOV（高色深）"],
      ],
      previous.outputFormat,
      "apiVideoOutputFormat",
      node,
    );
    formatField.classList.add("canvas-api-video-format-field");
    formatField.querySelector("select")?.classList.add("canvas-api-video-format");
    formatField.querySelector("select")?.addEventListener("change", () => notifyChange());

    const seedField = document.createElement("label");
    seedField.className = "canvas-h3-field canvas-api-video-seed-field";
    const seedCaption = document.createElement("span");
    seedCaption.textContent = "随机种子";
    const seedInput = document.createElement("input");
    seedInput.type = "number";
    seedInput.className = "canvas-api-video-seed";
    seedInput.min = "-1";
    seedInput.max = "2147483647";
    seedInput.step = "1";
    seedInput.placeholder = "留空或 -1 为随机";
    seedInput.value = previous.seed;
    seedInput.addEventListener("input", () => {
      node.dataset.apiVideoSeed = seedInput.value.trim();
      scheduleCanvasSave?.();
    });
    seedField.append(seedCaption, seedInput);

    const flagsField = document.createElement("div");
    flagsField.className = "canvas-h3-field canvas-api-video-flags-field";
    const flagsCaption = document.createElement("span");
    flagsCaption.textContent = "生成选项";
    const flagsGrid = document.createElement("div");
    flagsGrid.className = "canvas-api-video-flags-grid";
    const audioToggle = createToggle(
      document,
      "生成同步音频",
      previous.audio === "true",
      "canvas-api-video-flag-audio",
      (checked) => {
        node.dataset.apiVideoAudio = checked ? "true" : "false";
        notifyChange();
      },
    );
    const lastFrameToggle = createToggle(
      document,
      "返回尾帧图",
      previous.returnLastFrame === "true",
      "canvas-api-video-flag-last-frame",
      (checked) => {
        node.dataset.apiVideoReturnLastFrame = checked ? "true" : "false";
        notifyChange();
      },
    );
    const autoRouteToggle = createToggle(
      document,
      "自动匹配任务后缀",
      previous.autoRoute === "true",
      "canvas-api-video-flag-auto-route",
      (checked) => {
        node.dataset.apiVideoAutoRoute = checked ? "true" : "false";
        notifyChange();
      },
    );
    const watermarkToggle = createToggle(
      document,
      "添加 AI 水印",
      previous.watermark === "true",
      "canvas-api-video-flag-watermark",
      (checked) => {
        node.dataset.apiVideoWatermark = checked ? "true" : "false";
        notifyChange();
      },
    );
    const webSearchToggle = createToggle(
      document,
      "联网搜索增强",
      previous.webSearch === "true",
      "canvas-api-video-flag-web-search",
      (checked) => {
        node.dataset.apiVideoWebSearch = checked ? "true" : "false";
        notifyChange();
      },
    );
    flagsGrid.append(
      audioToggle.wrap,
      lastFrameToggle.wrap,
      autoRouteToggle.wrap,
      watermarkToggle.wrap,
      webSearchToggle.wrap,
    );
    flagsField.append(flagsCaption, flagsGrid);

    const externalRefsField = document.createElement("details");
    externalRefsField.className = "canvas-h3-field canvas-api-video-external-refs-field";
    externalRefsField.open = Boolean(String(previous.externalRefs || "").trim());
    const externalRefsSummary = document.createElement("summary");
    externalRefsSummary.className = "canvas-api-video-external-summary";
    externalRefsSummary.textContent = "外部素材链接 / asset://（可选）";
    const externalRefsInput = document.createElement("textarea");
    externalRefsInput.className = "canvas-api-video-external-refs";
    externalRefsInput.rows = 2;
    externalRefsInput.placeholder = "每行一条，支持 https:// 公网图/音/视频链接或 APIMart asset:// ID";
    externalRefsInput.value = previous.externalRefs;
    if (stopCanvasTextWheel) externalRefsInput.addEventListener("wheel", stopCanvasTextWheel);
    externalRefsInput.addEventListener("input", () => {
      node.dataset.apiVideoExternalRefs = externalRefsInput.value;
      notifyChange();
    });
    externalRefsField.append(externalRefsSummary, externalRefsInput);

    const constraintNote = document.createElement("small");
    constraintNote.className = "canvas-h3-field canvas-api-video-constraint-note";
    constraintNote.hidden = true;

    const moreGroup = document.createElement("details");
    moreGroup.className = "canvas-h3-field canvas-api-video-more-group";
    const moreSummary = document.createElement("summary");
    moreSummary.className = "canvas-api-video-more-summary";
    moreSummary.textContent = "高级选项";
    const moreBody = document.createElement("div");
    moreBody.className = "canvas-api-video-more-body";
    moreBody.append(
      taskTypeField,
      formatField,
      seedField,
      externalRefsField,
    );
    moreGroup.append(moreSummary, moreBody);

    controls.append(
      modelField,
      genModeField,
      modeHint,
      ratioField,
      resolutionField,
      durationField,
      flagsField,
      imageModeField,
      moreGroup,
      constraintNote,
    );

    const actions = document.createElement("div");
    actions.className = "canvas-node-actions";
    const run = document.createElement("button");
    run.type = "button";
    run.className = "canvas-node-run canvas-api-video-run";
    run.addEventListener("click", () => runCanvasApiVideoNode?.(node));
    actions.append(run);

    const footer = document.createElement("div");
    footer.className = "canvas-h3-footer";
    const status = document.createElement("span");
    status.className = "canvas-h3-status";
    status.textContent = "输入描述即可生成";
    footer.append(status);

    node.append(inputPort, outputPort, bar, promptField, reference, controls, actions, footer, createCanvasResizeHandle());
    syncCanvasApiVideoRunButton(node);
    syncCanvasApiVideoControls(node);
    syncCanvasApiVideoPrompt(node);
    if (node.dataset.apiVideoTaskId) watchCanvasApiVideoTask?.(node, 2000);
    globalThis.lucide?.createIcons?.({ attrs: { "aria-hidden": "true", "stroke-width": 1.8 } });
    scheduleCanvasConnectionRender?.();
  }

  return Object.freeze({ render });
});
