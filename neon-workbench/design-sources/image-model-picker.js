(function exposeImageModelPicker(root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.ImageModelPicker = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function createImageModelPickerModule() {
  "use strict";

  const HEALTH = Object.freeze({
    online: { label: "正常", rank: 0, tone: "healthy" },
    reachable: { label: "可连接", rank: 0, tone: "healthy" },
    slow: { label: "较慢", rank: 1, tone: "warning" },
    unknown: { label: "未检测", rank: 2, tone: "neutral" },
    unstable: { label: "不稳定", rank: 3, tone: "warning" },
    degraded: { label: "服务降级", rank: 3, tone: "warning" },
    "circuit-open": { label: "暂时停用", rank: 4, tone: "danger" },
    circuit_open: { label: "暂时停用", rank: 4, tone: "danger" },
    offline: { label: "离线", rank: 5, tone: "danger" },
    "connection-error": { label: "连接失败", rank: 5, tone: "danger" },
    "account-limited": { label: "账号受限", rank: 5, tone: "danger" },
    "auth-error": { label: "认证失败", rank: 5, tone: "danger" },
    "balance-error": { label: "余额不足", rank: 5, tone: "danger" },
    disabled: { label: "已停用", rank: 6, tone: "danger" },
  });

  function unique(values) {
    return [...new Set((Array.isArray(values) ? values : []).map(String).filter(Boolean))];
  }

  function healthFor(value) {
    const state = String(value || "unknown").trim().toLowerCase();
    return { state, ...(HEALTH[state] || HEALTH.unknown) };
  }

  function primaryName(model) {
    if (model?.modelId) return String(model.modelId).trim();
    const providerName = String(model?.providerName || "").trim();
    const displayName = String(model?.displayName || model?.name || model?.modelId || model?.id || "").trim();
    const suffix = providerName ? ` · ${providerName}` : "";
    if (suffix && displayName.endsWith(suffix)) {
      return displayName.slice(0, -suffix.length).trim();
    }
    const dotIndex = displayName.lastIndexOf(" · ");
    return dotIndex > 0 ? displayName.slice(0, dotIndex).trim() : displayName;
  }

  const VIDEO_FAMILY_RULES = Object.freeze([
    { name: "Seedance", test: /seedance/i },
    { name: "即梦", test: /jimeng|dreamina/i, protocol: "cli:jimeng" },
    { name: "MiniMax", test: /minimax|hailuo|video-01/i },
    { name: "可灵 Kling", test: /kling/i },
    { name: "Veo", test: /(?:^|[^a-z])veo(?:[^a-z]|$)/i },
    { name: "Sora", test: /(?:^|[^a-z])sora(?:[^a-z]|$)/i },
    { name: "Runway", test: /runway|gen[-_]?[234]/i },
    { name: "通义万相 Wan", test: /wanx|happywan|(?:^|[^a-z])wan(?:[-_ ]?\d|$)/i },
    { name: "Vidu", test: /vidu/i },
    { name: "PixVerse", test: /pixverse/i },
    { name: "Luma", test: /luma|(?:^|[^a-z])ray[-_ ]?\d/i },
    { name: "Pika", test: /(?:^|[^a-z])pika/i },
  ]);

  const IMAGE_FAMILY_RULES = Object.freeze([
    { name: "Seedream", test: /seedream/i },
    { name: "GPT Image", test: /gpt[-_ ]?image|dall[-_ ]?e/i },
    { name: "Nano Banana", test: /nano[-_.]?banana|gemini/i },
    { name: "Midjourney", test: /midjourney|^mj(?:[-_]|$)/i, modelProtocol: "midjourney" },
    { name: "Flux", test: /flux/i },
    { name: "即梦", test: /jimeng|dreamina/i, protocol: "cli:jimeng" },
    { name: "通义 Qwen", test: /qwen|wanx/i },
    { name: "Z-Image", test: /z[-_]?image/i },
    { name: "Ideogram", test: /ideogram/i },
    { name: "Recraft", test: /recraft/i },
    { name: "可灵 Kolors", test: /kling|kolors/i },
  ]);

  function inferModelFamily(model, modelKind = "image") {
    const rules = modelKind === "video" ? VIDEO_FAMILY_RULES : IMAGE_FAMILY_RULES;
    const probe = [model?.modelId, model?.primaryName, model?.displayName, model?.name, model?.id]
      .filter(Boolean).join(" ");
    const providerProtocol = String(model?.providerProtocol || "").toLowerCase();
    const modelProtocol = String(model?.modelProtocol || model?.protocol || "").toLowerCase();
    for (const rule of rules) {
      if (rule.protocol && providerProtocol === rule.protocol) return rule.name;
      if (rule.modelProtocol && modelProtocol === rule.modelProtocol) return rule.name;
      if (rule.test.test(probe)) return rule.name;
    }
    return "其他模型";
  }

  function videoCapabilityBadges(model) {
    const vp = model?.videoParameters;
    if (!vp || typeof vp !== "object") return ["视频生成"];
    const badges = [];
    const res = Array.isArray(vp.resolutions) ? vp.resolutions : [];
    if (res.length) {
      const rank = value => {
        const v = String(value || "").toLowerCase();
        if (v.includes("4k")) return 4000;
        if (v.includes("2k")) return 2000;
        if (v.includes("1080")) return 1080;
        if (v.includes("720")) return 720;
        if (v.includes("480")) return 480;
        return 0;
      };
      const best = [...res].sort((a, b) => rank(b) - rank(a))[0] || res[res.length - 1];
      const bestLabel = String(best || "").replace(/^native/i, "").toUpperCase();
      badges.push(res.length > 1 ? `最高 ${bestLabel}` : bestLabel);
    }
    if (vp.duration?.min && vp.duration?.max) {
      badges.push(`${vp.duration.min}–${vp.duration.max}秒`);
    }
    if (vp.controls?.generateAudio) badges.push("有声");
    if ((vp.references?.maxVideos || 0) > 0) badges.push("多模态");
    return badges.length ? badges : ["视频生成"];
  }

  function resolveModelId(models, value) {
    const id = String(value || "");
    const entries = Array.isArray(models) ? models : [];
    if (entries.some(model => model.id === id)) return id;
    return entries.find(model => Array.isArray(model.legacyIds) && model.legacyIds.includes(id))?.id || id;
  }

  function resolutionBadge(values) {
    const labels = unique(values).map((value) => {
      const normalized = String(value).trim().toUpperCase().replace(/K$/, "");
      return normalized === "512" ? "512" : `${normalized}K`;
    });
    return labels.length ? labels.join("/") : "";
  }

  function normalizeCatalog(models, modelKind = "image") {
    return (Array.isArray(models) ? models : []).flatMap((model, index) => {
      const capabilities = unique(model?.capabilities);
      if (modelKind === "image" && !capabilities.some((value) => value === "image.generate" || value === "generation")) return [];
      if (modelKind === "video" && capabilities.length && !capabilities.some((value) => value === "video.generate" || value === "video")) return [];
      const id = String(model?.id || "").trim();
      if (!id) return [];
      const providerName = String(model?.providerName || "未命名 API").trim() || "未命名 API";
      const health = healthFor(model?.state);
      const badges = modelKind === "text"
        ? ["文字", capabilities.includes("llm.chat.vision") ? "视觉理解" : ""].filter(Boolean)
        : modelKind === "video"
          ? videoCapabilityBadges(model)
          : [
            "文生图",
            capabilities.some((value) => value === "image.edit" || value === "edit") ? "图片编辑" : "",
            resolutionBadge(model?.resolutions),
          ].filter(Boolean);
      const cleanName = primaryName(model);
      return [{
        ...model,
        id,
        modelId: String(model?.modelId || cleanName || id).trim(),
        providerId: String(model?.providerId || "").trim(),
        providerName,
        primaryName: cleanName,
        family: inferModelFamily({ ...model, primaryName: cleanName }, modelKind),
        capabilities,
        resolutions: unique(model?.resolutions),
        badges,
        health,
        providerSortOrder: Number.isFinite(Number(model?.providerSortOrder)) ? Number(model.providerSortOrder) : index,
        modelSortOrder: Number.isFinite(Number(model?.modelSortOrder)) ? Number(model.modelSortOrder) : index,
      }];
    });
  }

  function compareModels(left, right) {
    return left.health.rank - right.health.rank
      || left.providerSortOrder - right.providerSortOrder
      || left.modelSortOrder - right.modelSortOrder
      || left.primaryName.localeCompare(right.primaryName, "zh-CN");
  }

  function groupModels(models) {
    const groups = new Map();
    for (const model of [...(Array.isArray(models) ? models : [])].sort(compareModels)) {
      const key = model.providerId || model.providerName;
      const group = groups.get(key) || {
        providerId: model.providerId,
        providerName: model.providerName,
        rank: model.health.rank,
        providerSortOrder: model.providerSortOrder,
        models: [],
      };
      group.rank = Math.min(group.rank, model.health.rank);
      group.models.push(model);
      groups.set(key, group);
    }
    return [...groups.values()].sort((left, right) => left.rank - right.rank
      || left.providerSortOrder - right.providerSortOrder
      || left.providerName.localeCompare(right.providerName, "zh-CN"));
  }

  function filterModels(models, query, getDisplayName) {
    const tokens = String(query || "").trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (!tokens.length) return [...(Array.isArray(models) ? models : [])];
    return (Array.isArray(models) ? models : []).filter((model) => {
      const haystack = [getDisplayName?.(model), model.primaryName, model.displayName, model.modelId, model.providerName, ...model.badges]
        .join(" ").toLowerCase();
      return tokens.every((token) => haystack.includes(token));
    });
  }

  function preferenceKey(scope) {
    const safeScope = String(scope || "anonymous").trim().replace(/[^a-z0-9_-]/gi, "_") || "anonymous";
    return `ai-image-model-picker:${safeScope}`;
  }

  function readPreferences(storage, scope, models = []) {
    try {
      const parsed = JSON.parse(storage?.getItem?.(preferenceKey(scope)) || "{}");
      return {
        favorites: unique(unique(parsed?.favorites).map(id => resolveModelId(models, id))),
        recent: unique(unique(parsed?.recent).map(id => resolveModelId(models, id))).slice(0, 5),
      };
    } catch {
      return { favorites: [], recent: [] };
    }
  }

  function writePreferences(storage, scope, preferences) {
    const normalized = {
      favorites: unique(preferences?.favorites),
      recent: unique(preferences?.recent).slice(0, 5),
    };
    try { storage?.setItem?.(preferenceKey(scope), JSON.stringify(normalized)); } catch {}
    return normalized;
  }

  function toggleFavorite(storage, scope, id, models = []) {
    const current = readPreferences(storage, scope, models);
    const target = resolveModelId(models, id);
    current.favorites = current.favorites.includes(target)
      ? current.favorites.filter((value) => value !== target)
      : [...current.favorites, target];
    return writePreferences(storage, scope, current).favorites;
  }

  function recordRecent(storage, scope, id, models = []) {
    const current = readPreferences(storage, scope, models);
    const target = resolveModelId(models, id);
    current.recent = [target, ...current.recent.filter((value) => value !== target)].filter(Boolean).slice(0, 5);
    return writePreferences(storage, scope, current).recent;
  }

  function modelsForFilter(models, filter, preferences = {}) {
    const source = Array.isArray(models) ? models : [];
    const byId = new Map(source.map((model) => [model.id, model]));
    if (filter === "favorites" || filter === "recent") return unique(
      unique(preferences[filter]).map(id => resolveModelId(source, id)),
    ).map(id => byId.get(id)).filter(Boolean);
    if (filter === "recommended") return [...source].sort(compareModels).slice(0, 6);
    return source;
  }

  function getModelPresentation(model) {
    if (!model) return { primaryText: "自动选择", secondaryText: "推荐当前可用的图片模型", badges: [], health: healthFor("online") };
    const hasSuccessRate = model.successRate !== null
      && model.successRate !== undefined
      && model.successRate !== ""
      && Number.isFinite(Number(model.successRate));
    const details = [
      model.providerName,
      hasSuccessRate ? `${Number(model.successRate)}%` : "",
      Number(model.latencyMs) > 0 ? `${Math.round(Number(model.latencyMs))} ms` : "",
    ].filter(Boolean);
    return {
      primaryText: model.primaryName,
      secondaryText: details.join(" · "),
      badges: [...model.badges],
      health: model.health,
    };
  }

  function createElement(document, tag, className = "", text = "") {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text) element.textContent = text;
    return element;
  }

  function createSelectPicker(options = {}) {
    const select = options.select;
    const document = options.document || select?.ownerDocument;
    if (!select || !document) throw new TypeError("Image model picker requires a select element.");
    const modelKind = options.modelKind === "text" ? "text" : options.modelKind === "video" ? "video" : "image";
    const modelLabel = modelKind === "text" ? "文字模型" : modelKind === "video" ? "视频模型" : "图片模型";
    const allowAuto = options.allowAuto !== undefined ? Boolean(options.allowAuto) : modelKind !== "video";
    const storage = options.storage || document.defaultView?.localStorage;
    const scope = () => String(options.getScope?.() || "anonymous");
    const mount = options.mount || createElement(document, "div");
    const variant = options.variant === "canvas" ? "canvas" : "workspace";
    mount.classList.add("image-model-picker", `is-${variant}`);
    mount.addEventListener("pointerdown", (event) => event.stopPropagation());
    mount.addEventListener("click", (event) => event.stopPropagation());
    if (!options.mount) select.parentNode?.insertBefore(mount, select);
    select.classList.add("image-model-source");
    select.setAttribute("aria-hidden", "true");
    select.tabIndex = -1;
    const clippingSurface = select.closest?.("#imageForm, .canvas-node") || null;

    const trigger = createElement(document, "button", "image-model-picker-trigger");
    trigger.type = "button";
    trigger.setAttribute("aria-haspopup", "dialog");
    trigger.setAttribute("aria-expanded", "false");
    const triggerStatus = createElement(document, "i", "image-model-health-dot");
    const triggerCopy = createElement(document, "span", "image-model-trigger-copy");
    const triggerTitle = createElement(document, "strong");
    const triggerMeta = createElement(document, "small");
    const triggerChevron = createElement(document, "b", "image-model-trigger-chevron", "⌄");
    triggerCopy.append(triggerTitle, triggerMeta);
    trigger.append(triggerStatus, triggerCopy, triggerChevron);

    const popover = createElement(document, "div", "image-model-picker-popover");
    popover.hidden = true;
    popover.setAttribute("role", "dialog");
    popover.setAttribute("aria-label", `选择${modelLabel}`);
    const toolbar = createElement(document, "div", "image-model-picker-toolbar");
    const searchWrap = createElement(document, "label", "image-model-picker-search");
    const searchIcon = createElement(document, "span", "", "⌕");
    const search = createElement(document, "input");
    search.type = "search";
    search.placeholder = "搜索模型或 API 站点";
    search.autocomplete = "off";
    const close = createElement(document, "button", "image-model-picker-close", "×");
    close.type = "button";
    close.setAttribute("aria-label", "关闭模型选择器");
    searchWrap.append(searchIcon, search);
    toolbar.append(searchWrap, close);

    const filters = createElement(document, "div", "image-model-picker-filters");
    const filterLabels = { recommended: "推荐", recent: "最近", favorites: "收藏", all: "全部" };
    Object.entries(filterLabels).forEach(([value, label]) => {
      const button = createElement(document, "button", value === "recommended" ? "active" : "", label);
      button.type = "button";
      button.dataset.modelFilter = value;
      filters.append(button);
    });
    const body = createElement(document, "div", "image-model-picker-body");
    const seriesNav = createElement(document, "aside", "image-model-series-nav");
    seriesNav.setAttribute("aria-label", "模型系列");
    seriesNav.hidden = true;
    const list = createElement(document, "div", "image-model-picker-list");
    list.setAttribute("role", "listbox");
    body.append(seriesNav, list);
    const footer = createElement(document, "footer", "image-model-picker-footer");
    const summary = createElement(document, "span", "", "按站点分组显示");
    const manage = createElement(document, "button", "", "API 设置");
    manage.type = "button";
    footer.append(summary, manage);
    popover.append(toolbar, filters, body, footer);
    mount.append(trigger);
    document.body.append(popover);
    popover.addEventListener("pointerdown", (event) => event.stopPropagation());
    popover.addEventListener("click", (event) => event.stopPropagation());
    select.classList.add("is-picker-enhanced");

    let models = [];
    let activeFilter = "recommended";
    let activeSeries = "__all__";
    let flora = false;
    const collapsed = new Set();

    function usesSeriesLayout() {
      return flora && (modelKind === "image" || modelKind === "video");
    }

    const floraHeader = createElement(document, "div", "flora-model-picker-heading");
    popover.prepend(floraHeader);

    function lucideIcon(name, className = "") {
      const element = createElement(document, "i", className);
      element.dataset.lucide = name;
      element.setAttribute("aria-hidden", "true");
      return element;
    }

    function renderIcons() {
      if (flora) document.defaultView?.lucide?.createIcons?.({ attrs: { "aria-hidden": "true", "stroke-width": 1.8 } });
    }

    function preferences() {
      return readPreferences(storage, scope(), models);
    }

    function selectedModel() {
      if (select.dataset.catalogUnavailable === "true") return null;
      return models.find((model) => model.id === select.value) || models[0] || null;
    }

    function isAutomatic() {
      return allowAuto && select.dataset.modelSelection === "auto";
    }

    function renderTrigger() {
      const model = selectedModel();
      const presentation = isAutomatic()
        ? getModelPresentation(null)
        : getModelPresentation(model);
      if (!isAutomatic() && model && options.getDisplayName) presentation.primaryText = options.getDisplayName(model) || presentation.primaryText;
      if (!isAutomatic() && model && options.getVariants) {
        const variant = options.getVariants(model).find(item => item.key === options.getVariant?.());
        if (variant) presentation.primaryText = variant.label;
      }
      if (!isAutomatic() && !model) {
        presentation.primaryText = modelKind === "video" ? "请先添加视频模型" : "请先添加模型";
        presentation.secondaryText = "前往 API 设置添加";
      }
      if (select.dataset.catalogUnavailable === "true") {
        presentation.primaryText = "请重新选择模型";
        presentation.secondaryText = "原模型已移除或能力不匹配";
      }
      const previousText = triggerTitle.textContent;
      triggerTitle.textContent = presentation.primaryText;
      triggerMeta.textContent = isAutomatic()
        ? `${model?.providerName || ""}${model ? " · 当前推荐" : ""}`
        : presentation.secondaryText || presentation.badges.join(" · ");
      triggerStatus.dataset.state = isAutomatic() ? "auto" : presentation.health.tone;
      trigger.title = `${triggerTitle.textContent}${model?.providerName && !isAutomatic() ? `（${model.providerName}）` : triggerMeta.textContent ? ` · ${triggerMeta.textContent}` : ""}`;
      trigger.setAttribute("aria-label", `选择${modelLabel}，当前：${triggerTitle.textContent}`);
      floraHeader.textContent = `选择模型：${triggerTitle.textContent}`;
      if (previousText !== triggerTitle.textContent) {
        const EventConstructor = document.defaultView?.Event || globalThis.Event;
        if (EventConstructor) select.dispatchEvent(new EventConstructor("flora-model-trigger-updated"));
      }
    }

    function choose(selectionId, variant) {
      if (selectionId === "__auto__") {
        const recommended = [...models].sort(compareModels)[0] || null;
        if (recommended) select.value = recommended.id;
        select.dataset.modelSelection = "auto";
      } else {
        select.value = selectionId;
        select.dataset.modelSelection = "exact";
        recordRecent(storage, scope(), selectionId, models);
      }
      if (variant) options.onVariantSelect?.(models.find(model => model.id === selectionId), variant);
      renderTrigger();
      const EventConstructor = document.defaultView?.Event || globalThis.Event;
      select.dispatchEvent(new EventConstructor("change", { bubbles: true }));
      closePopover();
      if (flora) trigger.focus();
      options.onSelect?.({ mode: isAutomatic() ? "auto" : "exact", model: selectedModel() });
    }

    function createModelRow(model, variant) {
      const row = createElement(document, "div", "image-model-picker-row");
      row.dataset.modelId = model.id;
      if (variant) row.dataset.modelVariant = variant.key;
      const isSelected = !isAutomatic() && select.value === model.id && (!variant || options.getVariant?.() === variant.key);
      row.setAttribute("role", "option");
      row.setAttribute("aria-selected", String(isSelected));
      const chooseButton = createElement(document, "button", "image-model-picker-choice");
      chooseButton.type = "button";
      const status = createElement(document, "i", "image-model-health-dot");
      status.dataset.state = model.health.tone;
      const copy = createElement(document, "span");
      const title = createElement(document, "strong", "", variant?.label || options.getDisplayName?.(model) || model.primaryName);
      const detailText = usesSeriesLayout()
        ? model.badges.join(" · ")
        : [model.badges.join(" · "), model.health.label].filter(Boolean).join(" · ");
      const detail = createElement(document, "small", "", detailText);
      copy.append(title);
      if (detailText && (!flora || usesSeriesLayout())) copy.append(detail);
      if (flora) {
        chooseButton.append(copy);
        if (usesSeriesLayout() && isSelected) chooseButton.append(lucideIcon("check", "flora-model-option-check"));
      } else chooseButton.append(status, copy);
      chooseButton.addEventListener("click", () => choose(model.id, variant));
      const favorite = createElement(document, "button", "image-model-favorite", preferences().favorites.includes(model.id) ? "★" : "☆");
      favorite.type = "button";
      favorite.setAttribute("aria-label", "收藏模型");
      favorite.setAttribute("aria-pressed", String(preferences().favorites.includes(model.id)));
      if (flora) {
        favorite.textContent = "";
        favorite.append(lucideIcon("star"));
        favorite.title = "收藏模型";
      }
      favorite.addEventListener("click", () => {
        toggleFavorite(storage, scope(), model.id, models);
        renderList();
      });
      row.append(chooseButton);
      if (!flora) row.append(favorite);
      return row;
    }

    function createAutoRow() {
      const recommended = [...models].sort(compareModels)[0] || null;
      const row = createElement(document, "button", "image-model-picker-auto");
      row.type = "button";
      row.dataset.modelId = "__auto__";
      row.setAttribute("role", "option");
      row.setAttribute("aria-selected", String(isAutomatic()));
      const mark = flora ? lucideIcon("sparkles", "flora-model-option-icon") : createElement(document, "span", "", "✨");
      const copy = createElement(document, "span");
      copy.append(
        createElement(document, "strong", "", "自动选择（推荐）"),
        createElement(document, "small", "", recommended ? `当前推荐 ${recommended.primaryName} · ${recommended.providerName}` : "按健康状态自动选择"),
      );
      if (flora) {
        copy.querySelector("strong").textContent = "自动选择";
        copy.querySelector("small").remove();
        row.append(copy);
      } else row.append(mark, copy);
      row.addEventListener("click", () => choose("__auto__"));
      return row;
    }

    function buildSeriesEntries(availableModels) {
      const rules = modelKind === "video" ? VIDEO_FAMILY_RULES : IMAGE_FAMILY_RULES;
      const order = new Map(rules.map((rule, idx) => [rule.name, idx]));
      const counts = new Map();
      for (const model of availableModels) {
        const family = model.family || inferModelFamily(model, modelKind);
        counts.set(family, (counts.get(family) || 0) + 1);
      }
      return [...counts.entries()]
        .sort(([a], [b]) => {
          const rankA = order.has(a) ? order.get(a) : 999;
          const rankB = order.has(b) ? order.get(b) : 999;
          if (rankA !== rankB) return rankA - rankB;
          if (a === "其他模型") return 1;
          if (b === "其他模型") return -1;
          return a.localeCompare(b, "zh-CN");
        })
        .map(([name, count]) => ({ name, count }));
    }

    function renderSeriesNav(availableModels, prefs) {
      seriesNav.replaceChildren();
      const seriesList = buildSeriesEntries(availableModels);
      const validIds = new Set(["__all__", "__recent__", ...seriesList.map(item => item.name)]);
      if (!validIds.has(activeSeries)) activeSeries = "__all__";
      const makeNavButton = (id, label, iconName, count) => {
        const btn = createElement(document, "button", "image-model-series-item");
        btn.type = "button";
        btn.dataset.seriesId = id;
        const isActive = activeSeries === id && !search.value.trim();
        btn.classList.toggle("is-active", isActive);
        btn.setAttribute("aria-pressed", String(isActive));
        if (iconName) btn.append(lucideIcon(iconName, "image-model-series-icon"));
        const text = createElement(document, "span", "image-model-series-name", label);
        btn.append(text);
        if (isActive && id !== "__all__" && id !== "__recent__") {
          btn.append(lucideIcon("chevron-right", "image-model-series-arrow"));
        } else if (Number.isFinite(count) && count > 0) {
          btn.append(createElement(document, "small", "image-model-series-count", String(count)));
        }
        btn.addEventListener("click", () => {
          activeSeries = id;
          if (search.value.trim()) search.value = "";
          renderList();
        });
        return btn;
      };
      const recentCount = modelsForFilter(availableModels, "recent", prefs).length;
      const topGroup = createElement(document, "div", "image-model-series-group");
      topGroup.append(
        makeNavButton("__all__", "所有模型", "layout-grid", availableModels.length),
        makeNavButton("__recent__", "最近使用", "clock-3", recentCount),
      );
      seriesNav.append(topGroup);
      if (seriesList.length) {
        const heading = createElement(document, "div", "image-model-series-heading", "模型系列");
        const familyGroup = createElement(document, "div", "image-model-series-group");
        seriesList.forEach(({ name, count }) => {
          familyGroup.append(makeNavButton(name, name, "", count));
        });
        seriesNav.append(heading, familyGroup);
      }
    }

    function renderList() {
      list.replaceChildren();
      const prefs = preferences();
      const seriesMode = usesSeriesLayout();
      popover.classList.toggle("is-series-layout", seriesMode);
      seriesNav.hidden = !seriesMode;
      const baseCandidates = modelsForFilter(models, flora ? "all" : activeFilter, prefs);
      const available = options.getDisplayModels?.(baseCandidates, select.value) || baseCandidates;
      if (seriesMode) renderSeriesNav(available, prefs);
      const query = search.value.trim().toLowerCase();
      let scoped = available;
      if (seriesMode && !query) {
        if (activeSeries === "__recent__") {
          scoped = modelsForFilter(available, "recent", prefs);
        } else if (activeSeries !== "__all__") {
          scoped = available.filter(model => (model.family || inferModelFamily(model, modelKind)) === activeSeries);
        }
      }
      const directMatches = new Set(filterModels(scoped, query, options.getDisplayName).map(model => model.id));
      const queried = scoped.filter(model => directMatches.has(model.id) || (options.getVariants?.(model) || []).some(variant => variant.label.toLowerCase().includes(query)));
      if (seriesMode) {
        const paneTitle = query
          ? `搜索结果`
          : activeSeries === "__all__"
            ? "所有模型"
            : activeSeries === "__recent__"
              ? "最近使用"
              : activeSeries;
        const paneHead = createElement(document, "div", "image-model-pane-head");
        paneHead.append(
          createElement(document, "span", "", paneTitle),
          createElement(document, "small", "", `${queried.length} 个`),
        );
        list.append(paneHead);
      }
      const showAuto = allowAuto && !query && (seriesMode ? activeSeries === "__all__" : ["recommended", "all"].includes(activeFilter));
      if (showAuto) list.append(createAutoRow());
      const groups = groupModels(queried);
      for (const group of groups) {
        const section = createElement(document, "section", "image-model-provider-group");
        section.dataset.providerId = group.providerId;
        const groupButton = createElement(document, "button", "image-model-provider-heading");
        groupButton.type = "button";
        groupButton.setAttribute("aria-expanded", String(!collapsed.has(group.providerId)));
        const name = createElement(document, "strong", "", group.providerName);
        const count = createElement(document, "span", "", `${group.models.length} 个模型`);
        const chevron = flora ? lucideIcon(collapsed.has(group.providerId) ? "chevron-right" : "chevron-down") : createElement(document, "b", "", collapsed.has(group.providerId) ? "›" : "⌄");
        groupButton.append(name, count, chevron);
        const rows = createElement(document, "div", "image-model-provider-models");
        rows.hidden = collapsed.has(group.providerId);
        group.models.forEach((model) => {
          const variants = options.getVariants?.(model) || [];
          if (variants.length) variants.filter(variant => directMatches.has(model.id) || variant.label.toLowerCase().includes(query)).forEach(variant => rows.append(createModelRow(model, variant)));
          else rows.append(createModelRow(model));
        });
        groupButton.addEventListener("click", () => {
          if (collapsed.has(group.providerId)) collapsed.delete(group.providerId);
          else collapsed.add(group.providerId);
          renderList();
          if (flora) Array.from(list.children).find(section => section.dataset.providerId === group.providerId)
            ?.querySelector(".image-model-provider-heading")?.focus();
        });
        section.append(groupButton, rows);
        list.append(section);
      }
      if (!groups.length && !(models.length && showAuto)) {
        const empty = createElement(document, "div", "image-model-picker-empty");
        const emptyTitle = seriesMode && activeSeries === "__recent__" && !query
          ? "暂无最近使用记录"
          : activeFilter === "favorites"
            ? "还没有收藏模型"
            : "没有匹配的模型";
        const emptyDesc = seriesMode && activeSeries === "__recent__" && !query
          ? "选择并使用任意模型后会自动出现在这里"
          : flora
            ? models.length ? "换个模型或服务商名称搜索" : `请在 API 设置中添加${modelLabel}`
            : "可切换筛选或搜索 API 站点名称";
        empty.append(
          createElement(document, "strong", "", emptyTitle),
          createElement(document, "span", "", emptyDesc),
        );
        list.append(empty);
      }
      summary.textContent = `${queried.length} 个模型 · ${groups.length} 个站点`;
      const displayModels = options.getDisplayModels?.(models, select.value) || models;
      const choiceCount = displayModels.reduce((count, model) => count + Math.max(1, (options.getVariants?.(model) || []).length), 0);
      searchWrap.hidden = flora && !seriesMode && choiceCount <= 8;
      toolbar.classList.toggle("is-compact", flora && !seriesMode && choiceCount <= 8);
      renderIcons();
      if (flora) positionPopover();
    }

    function positionPopover() {
      if (popover.hidden) return;
      const view = document.defaultView;
      const physicalViewportWidth = Math.max(240, Number(view?.innerWidth || 1280));
      const physicalViewportHeight = Math.max(280, Number(view?.innerHeight || 800));
      const requestedScale = Number(document.documentElement?.dataset?.uiScale || 1);
      const systemScale = [0.75, 1, 1.25, 1.5, 1.75].includes(requestedScale) ? requestedScale : 1;
      const viewportWidth = physicalViewportWidth / systemScale;
      const viewportHeight = physicalViewportHeight / systemScale;
      const physicalTriggerRect = trigger.getBoundingClientRect();
      if (flora) {
        const targetWidth = usesSeriesLayout() ? 580 : 440;
        const targetMaxHeight = usesSeriesLayout() ? 520 : 560;
        popover.style.transform = "none";
        popover.style.position = "fixed";
        popover.style.right = "auto";
        popover.style.bottom = "auto";
        popover.style.height = "auto";
        popover.style.width = `${Math.min(targetWidth, physicalViewportWidth - 32)}px`;
        popover.style.maxHeight = `${Math.min(targetMaxHeight, physicalViewportHeight - 32)}px`;
        const height = popover.getBoundingClientRect().height;
        const above = physicalTriggerRect.top - height - 8;
        const below = physicalTriggerRect.bottom + 8;
        const top = above >= 16 ? above : below + height <= physicalViewportHeight - 16 ? below : Math.max(16, physicalViewportHeight - height - 16);
        popover.style.left = `${Math.max(16, Math.min(physicalTriggerRect.left, physicalViewportWidth - popover.offsetWidth - 16))}px`;
        popover.style.top = `${top}px`;
        return;
      }
      const triggerRect = {
        top: physicalTriggerRect.top / systemScale,
        right: physicalTriggerRect.right / systemScale,
        bottom: physicalTriggerRect.bottom / systemScale,
        left: physicalTriggerRect.left / systemScale,
      };
      const compact = viewportWidth <= 760 || viewportHeight <= 760;
      popover.style.position = "fixed";
      popover.style.transform = `scale(${systemScale})`;
      popover.style.transformOrigin = "top left";
      popover.style.right = "auto";
      popover.style.bottom = "auto";
      if (compact) {
        const sideInset = Math.min(12, Math.max(6, viewportWidth * 0.025));
        const topGuard = Math.min(86, Math.max(12, viewportHeight * 0.18));
        const bottomGuard = Math.min(92, Math.max(12, viewportHeight * 0.18));
        const width = Math.max(160, viewportWidth - (sideInset * 2));
        const height = Math.max(150, viewportHeight - topGuard - bottomGuard);
        popover.style.top = `${topGuard * systemScale}px`;
        popover.style.left = `${sideInset * systemScale}px`;
        popover.style.width = `${width}px`;
        popover.style.height = `${height}px`;
        popover.style.maxHeight = "none";
        return;
      }
      const width = Math.min(440, viewportWidth - 32);
      const left = Math.max(16, Math.min(triggerRect.left, viewportWidth - width - 16));
      const dockGuard = 96;
      const availableBelow = viewportHeight - triggerRect.bottom - dockGuard - 10;
      const openBelow = availableBelow >= 300;
      const logicalTop = openBelow
        ? triggerRect.bottom + 8
        : Math.max(16, triggerRect.top - Math.max(240, Math.min(560, triggerRect.top - 24)) - 8);
      popover.style.top = `${logicalTop * systemScale}px`;
      popover.style.left = `${left * systemScale}px`;
      popover.style.width = `${width}px`;
      popover.style.height = "auto";
      popover.style.maxHeight = `${Math.max(240, Math.min(560, openBelow ? availableBelow : triggerRect.top - 24))}px`;
    }

    function openPopover() {
      if (flora) {
        const portal = mount.closest("dialog[open]") || document.getElementById("canvasEditorScreen") || document.body;
        if (popover.parentElement !== portal) portal.append(popover);
      }
      popover.hidden = false;
      trigger.setAttribute("aria-expanded", "true");
      mount.classList.add("is-open");
      clippingSurface?.classList.add("is-model-picker-open");
      renderList();
      positionPopover();
      requestAnimationFrame(() => {
        if (popover.hidden || !popover.isConnected) return;
        if (flora) {
          const choices = visibleFloraChoices();
          const selected = choices.find((button) => button.getAttribute("aria-selected") === "true" || button.closest('[aria-selected="true"]'));
          (selected || choices[0] || close).focus();
        }
        else search.focus();
      });
    }

    function closePopover() {
      if (!popover.hidden) popover.hidden = true;
      trigger.setAttribute("aria-expanded", "false");
      if (mount.classList.contains("is-open")) mount.classList.remove("is-open");
      if (clippingSurface?.classList.contains("is-model-picker-open")) clippingSurface.classList.remove("is-model-picker-open");
    }

    trigger.addEventListener("click", () => popover.hidden ? openPopover() : closePopover());
    close.addEventListener("click", () => { closePopover(); if (flora) trigger.focus(); });
    search.addEventListener("input", renderList);
    filters.addEventListener("click", (event) => {
      const button = event.target.closest("[data-model-filter]");
      if (!button) return;
      activeFilter = button.dataset.modelFilter;
      filters.querySelectorAll("button").forEach((item) => item.classList.toggle("active", item === button));
      renderList();
    });
    manage.addEventListener("click", () => {
      closePopover();
      options.onManage?.();
    });
    const handleDocumentPointerDown = (event) => {
      if (!popover.hidden && !mount.contains(event.target) && !popover.contains(event.target)) closePopover();
    };
    const handleDocumentKeyDown = (event) => {
      if (event.key === "Escape" && !popover.hidden) {
        closePopover();
        trigger.focus();
      }
    };
    document.addEventListener("pointerdown", handleDocumentPointerDown);
    document.addEventListener("keydown", handleDocumentKeyDown);
    document.defaultView?.addEventListener("resize", positionPopover);
    document.defaultView?.addEventListener("ai-os-preferences-applied", positionPopover);
    document.addEventListener("scroll", positionPopover, true);

    function visibleFloraChoices() {
      return Array.from(popover.querySelectorAll(".image-model-picker-auto, .image-model-picker-choice"))
        .filter((button) => !button.disabled && button.getClientRects().length > 0);
    }

    popover.addEventListener("keydown", (event) => {
      if (!flora || !["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key) || event.target === search) return;
      const choices = visibleFloraChoices();
      if (!choices.length) return;
      event.preventDefault();
      const index = choices.indexOf(document.activeElement);
      const next = event.key === "Home" ? 0 : event.key === "End" ? choices.length - 1
        : (index + (event.key === "ArrowDown" ? 1 : -1) + choices.length) % choices.length;
      choices[next].focus();
    });

    function setPresentation(value) {
      const next = value === "flora";
      if (next === flora) return;
      closePopover();
      flora = next;
      mount.classList.toggle("is-flora", flora);
      popover.classList.toggle("flora-generator-model-popover", flora);
      const portal = flora ? document.getElementById("canvasEditorScreen") : document.body;
      (portal || document.body).append(popover);
      triggerChevron.replaceChildren();
      if (flora) triggerChevron.append(lucideIcon("chevron-down"));
      else triggerChevron.textContent = "⌄";
      close.replaceChildren();
      if (flora) close.append(lucideIcon("x"));
      else close.textContent = "×";
      searchIcon.replaceChildren();
      if (flora) searchIcon.append(lucideIcon("search"));
      else searchIcon.textContent = "⌕";
      close.title = "关闭模型选择";
      search.setAttribute("aria-label", `搜索${modelLabel}或服务商`);
      renderTrigger();
      renderList();
      renderIcons();
    }

    function setModels(nextModels) {
      models = normalizeCatalog(nextModels, modelKind);
      if (select.dataset.catalogUnavailable !== "true" && !models.some((model) => model.id === select.value) && models[0]) select.value = models[0].id;
      renderTrigger();
      if (!popover.hidden) renderList();
    }

    function refresh() {
      renderTrigger();
      if (!popover.hidden) renderList();
    }

    function destroy() {
      document.removeEventListener("pointerdown", handleDocumentPointerDown);
      document.removeEventListener("keydown", handleDocumentKeyDown);
      document.defaultView?.removeEventListener("resize", positionPopover);
      document.defaultView?.removeEventListener("ai-os-preferences-applied", positionPopover);
      document.removeEventListener("scroll", positionPopover, true);
      popover.remove();
      mount.remove();
      select.classList.remove("is-picker-enhanced");
      select.removeAttribute("aria-hidden");
      select.removeAttribute("tabindex");
      clippingSurface?.classList.remove("is-model-picker-open");
    }

    setModels(options.models || []);
    return Object.freeze({ setModels, refresh, open: openPopover, close: closePopover, choose, destroy, mount, setPresentation, reposition: positionPopover });
  }

  return Object.freeze({
    primaryName,
    inferModelFamily,
    resolveModelId,
    normalizeCatalog,
    groupModels,
    filterModels,
    readPreferences,
    toggleFavorite,
    recordRecent,
    modelsForFilter,
    getModelPresentation,
    createSelectPicker,
  });
});
