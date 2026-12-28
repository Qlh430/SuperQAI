(function installFloraGeneratorComposer(root) {
  "use strict";

  root.NeonCanvasPerformanceFlags ||= { incrementalIcons: true, localScale: true, dirtySave: true, scopedComposer: true };
  const ownedPlacementProperties = root.__neonComposerPlacementProperties ||= new Set();
  if (root.NeonCanvasPerformanceFlags.scopedComposer !== false && root.CSS?.registerProperty) {
    for (const [name, syntax, initialValue] of [
      ['--flora-composer-left', '<length>', '0px'],
      ['--flora-composer-top', '<length>', '0px'],
      ['--flora-composer-width', '<length>', '640px'],
      ['--flora-composer-max-height', '<length>', '400px'],
      ['--flora-composer-counter-scale', '<number>', '1'],
    ]) {
      if (ownedPlacementProperties.has(name)) continue;
      try { root.CSS.registerProperty({ name, syntax, inherits: false, initialValue }); ownedPlacementProperties.add(name); } catch (_) {}
    }
  }

  const mounted = new Map();
  const enginePickers = new WeakMap();
  const COMPOSER_KINDS = new Set(["generator", "video-api", "minimax-h3", "midjourney", "llm", "audio-generator", "text"]);
  // 底排要在一行里放下生成方式/模型/参数入口与生成方式分段控件：
  // 带分段控件的 MiniMax H3 放宽到 960，其余节点保持 760。
  const COMPOSER_MAX_WIDTH = 760;
  const COMPOSER_WIDE_MAX_WIDTH = 960;

  function composerPanelWidth(viewportWidth, { wide = false, extraWidth = 0 } = {}) {
    const base = wide ? COMPOSER_WIDE_MAX_WIDTH : COMPOSER_MAX_WIDTH;
    const limit = Math.min(COMPOSER_WIDE_MAX_WIDTH, base + Math.max(0, Math.round(Number(extraWidth) || 0)));
    return Math.min(limit, Math.max(0, viewportWidth - 32));
  }

  let modelPickerMeasureCtx = null;
  function measureModelPickerLabelPx(label, titleEl) {
    try {
      if (!modelPickerMeasureCtx && typeof document !== "undefined" && typeof document.createElement === "function") {
        const canvas = document.createElement("canvas");
        modelPickerMeasureCtx = canvas?.getContext?.("2d") || null;
      }
      if (modelPickerMeasureCtx) {
        const style = titleEl && typeof root.getComputedStyle === "function" ? root.getComputedStyle(titleEl) : null;
        const font = style?.font || `${style?.fontWeight || "600"} ${style?.fontSize || "13px"} ${style?.fontFamily || "sans-serif"}`;
        modelPickerMeasureCtx.font = font;
        const measured = modelPickerMeasureCtx.measureText(label).width;
        if (Number.isFinite(measured) && measured > 0) return measured;
      }
    } catch (_) {}
    let textPx = 0;
    for (const ch of label) textPx += /[\u3000-\u9fff\uff00-\uffef]/.test(ch) ? 14 : 8.4;
    return textPx;
  }

  function modelPickerWidthNeed(state) {
    const titleEl = state?.modelPicker?.mount?.querySelector?.(".image-model-trigger-copy strong") || null;
    const label = titleEl?.textContent?.trim()
      || state?.modelSelect?.selectedOptions?.[0]?.textContent?.trim()
      || "";
    if (!label) return { pickerWidth: 0, extraWidth: 0 };
    const textPx = measureModelPickerLabelPx(label, titleEl);
    const pickerWidth = Math.min(340, Math.max(132, Math.ceil(textPx + 56)));
    const extraWidth = Math.min(200, Math.max(0, pickerWidth - 136));
    return { pickerWidth, extraWidth };
  }


  let selectedIds = null;
  let globalListenersBound = false;
  // The composer panel is positioned relative to its node, so its own screen
  // rect can be derived from the painted viewport plus the node's world
  // geometry. getBoundingClientRect() here would force a reflow of the whole
  // plane on every pan/zoom frame; this projection does not touch layout.
  let viewportOrigin = { left: 0, top: 0 };

  function refreshViewportOrigin() {
    const viewport = document.getElementById("infiniteCanvas");
    if (!viewport?.getBoundingClientRect) return;
    const rect = viewport.getBoundingClientRect();
    if (Number.isFinite(rect.left) && Number.isFinite(rect.top)) {
      viewportOrigin = { left: rect.left, top: rect.top };
    }
  }

  function projectShellRect(node, shell, dimensions) {
    const view = root.CanvasAppliedViewport;
    if (!view || !(Number(view.scale) > 0)) return null;
    const worldX = Number(node.dataset.x);
    const worldY = Number(node.dataset.y);
    if (!Number.isFinite(worldX) || !Number.isFinite(worldY)) return null;
    const width = Number(dimensions?.width) || shell.offsetWidth;
    const height = Number(dimensions?.height) || shell.offsetHeight;
    if (!(width > 0) || !(height > 0)) return null;
    const scale = Number(view.scale);
    const left = viewportOrigin.left + Number(view.x) + worldX * scale;
    const top = viewportOrigin.top + Number(view.y) + worldY * scale;
    const paintedWidth = width * scale;
    const paintedHeight = height * scale;
    return {
      left,
      top,
      width: paintedWidth,
      height: paintedHeight,
      right: left + paintedWidth,
      bottom: top + paintedHeight,
    };
  }

  function sourceOutsidePanel(node, selector, panel) {
    return Array.from(node.querySelectorAll(selector)).find((element) => !panel.contains(element))
      || panel.querySelector(selector);
  }

  function put(element, destination) {
    if (element && destination && element.parentElement !== destination) destination.append(element);
  }

  function createSection(className, label) {
    const section = document.createElement("section");
    section.className = className;
    section.setAttribute("aria-label", label);
    return section;
  }

  function mountEnginePicker(node) {
    node.querySelectorAll(".canvas-engine-switch").forEach((group) => {
      const buttons = Array.from(group.querySelectorAll(".canvas-engine-option[data-engine]"));
      if (!buttons.length) return;
      let state = enginePickers.get(group);
      if (!state) {
        const picker = document.createElement("select");
        picker.className = "flora-generation-mode";
        picker.setAttribute("aria-label", "生成方式");
        picker.title = "生成方式";
        buttons.forEach((button) => {
          const option = document.createElement("option");
          option.value = button.dataset.engine;
          option.textContent = option.value === "api" ? "API生成" : "ComfyUI生成";
          picker.append(option);
        });
        const stopPointer = (event) => event.stopPropagation();
        const change = (event) => {
          event.stopPropagation();
          const button = Array.from(group.querySelectorAll(".canvas-engine-option[data-engine]"))
            .find((candidate) => candidate.dataset.engine === picker.value);
          if (button && !button.disabled) button.click();
          if (picker.isConnected) picker.value = group.dataset.engine || "api";
        };
        for (const type of ["pointerdown", "click", "dblclick"]) picker.addEventListener(type, stopPointer);
        picker.addEventListener("change", change);
        state = { picker, originalLabel: group.getAttribute("aria-label") };
        enginePickers.set(group, state);
        group.append(picker);
        group.dataset.floraEnginePicker = "true";
        group.setAttribute("aria-label", "生成方式");
      }
      const value = group.dataset.engine || buttons.find((button) => button.classList.contains("is-active"))?.dataset.engine || "api";
      if (state.picker.value !== value) state.picker.value = value;
      buttons.forEach((button) => {
        const option = Array.from(state.picker.options).find((candidate) => candidate.value === button.dataset.engine);
        if (option && option.disabled !== button.disabled) option.disabled = button.disabled;
      });
    });
  }

  function unmountEnginePickers(node) {
    node?.querySelectorAll(".canvas-engine-switch").forEach((group) => {
      const state = enginePickers.get(group);
      if (!state) return;
      state.picker.remove();
      if (state.originalLabel === null) group.removeAttribute("aria-label");
      else group.setAttribute("aria-label", state.originalLabel);
      delete group.dataset.floraEnginePicker;
      enginePickers.delete(group);
    });
  }

  function referencePickerKindLabel(kind) {
    return ({ image: "图片", video: "视频", text: "文本", audio: "音频" })[kind] || "素材";
  }

  function referencePickerAssetEntry(entry, allowText = false) {
    const asset = entry?.asset;
    const resource = entry?.resource;
    const preview = entry?.preview;
    const rawKind = String(preview?.kind || resource?.type || "");
    const kind = allowText && ["document", "llm"].includes(rawKind) ? "text" : rawKind;
    const metadata = resource?.metadata;
    const original = metadata?.url || metadata?.localUrl;
    const url = String(original || preview?.url || "").trim();
    const text = allowText && kind === "text" ? String(metadata?.text || preview?.text || "") : "";
    if (!asset?.id || !(["image", "video", "audio"].includes(kind) && url || text.trim())) return null;
    return {
      id: `asset:${asset.id}`,
      source: "asset",
      assetId: String(asset.id),
      type: kind,
      url,
      ...(text ? { text } : {}),
      previewUrl: metadata?.thumbnailUrl || metadata?.posterUrl || metadata?.poster
        || preview?.thumbnailUrl || preview?.posterUrl || (kind === "image" && preview?.url !== url ? preview?.url : "") || "",
      name: String(asset.name || resource?.title || "资产").trim() || "资产",
      mimeType: String(resource?.metadata?.mimeType || ""),
    };
  }

  const REFERENCE_PICKER_GAP = 8;
  const PROMPT_MENTION_PICKER_HEIGHT = 520;

  function referencePickerBounds(viewport) {
    const canvas = viewport?.getBoundingClientRect();
    const visual = root.visualViewport;
    const left = visual?.offsetLeft ?? 0;
    const top = visual?.offsetTop ?? 0;
    return {
      left: Math.max(canvas?.left ?? left, left) + REFERENCE_PICKER_GAP,
      top: Math.max(canvas?.top ?? top, top) + REFERENCE_PICKER_GAP,
      right: Math.min(canvas?.right ?? Infinity, left + (visual?.width ?? document.documentElement.clientWidth)) - REFERENCE_PICKER_GAP,
      bottom: Math.min(canvas?.bottom ?? Infinity, top + (visual?.height ?? document.documentElement.clientHeight)) - REFERENCE_PICKER_GAP,
    };
  }

  function setReferencePickerLimit(picker, dimension, limit) {
    const name = `--flora-reference-max-${dimension}`;
    const value = `${limit}px`;
    if (picker.style.getPropertyValue(name) !== value) picker.style.setProperty(name, value);
  }

  function getPromptMentionCaret(mention) {
    const editor = mention.editor.element;
    const caret = mention.caret;
    if (!editor.contains(caret.startContainer)) return null;
    const viewport = editor.getBoundingClientRect();
    let box = caret.getBoundingClientRect();
    if (!box.height && !mention.range.collapsed) box = [...mention.range.getClientRects()].at(-1) || box;
    if (!box.height && caret.startContainer.nodeType === Node.ELEMENT_NODE) {
      const children = caret.startContainer.childNodes;
      const previous = children[caret.startOffset - 1];
      const adjacent = previous || children[caret.startOffset];
      if (adjacent) {
        const probe = caret.cloneRange();
        probe.selectNode(adjacent);
        const rects = [...probe.getClientRects()].filter(rect => rect.height);
        const edge = previous ? rects.at(-1) : rects[0];
        if (edge) box = { right: previous ? edge.right : edge.left, top: edge.top, bottom: edge.bottom, height: edge.height };
      }
    }
    if (!box.height) {
      // Empty contenteditables have no Range box until their first character.
      const style = root.getComputedStyle(editor);
      const scale = viewport.width / (editor.offsetWidth || viewport.width || 1);
      const x = viewport.left + (editor.clientLeft + parseFloat(style.paddingLeft) - editor.scrollLeft) * scale;
      const height = (parseFloat(style.lineHeight) || parseFloat(style.fontSize)) * scale;
      const top = viewport.top + (editor.clientTop + parseFloat(style.paddingTop) - editor.scrollTop) * scale;
      box = { right: x, top, bottom: top + height };
    }
    if (box.right < viewport.left - 1 || box.right > viewport.right + 1 || box.bottom <= viewport.top || box.top >= viewport.bottom) return null;
    return { x: box.right, top: Math.max(box.top, viewport.top), bottom: Math.min(box.bottom, viewport.bottom) };
  }

  function placePromptMentionPicker(picker, caret, bounds) {
    const width = bounds.right - bounds.left;
    const gap = REFERENCE_PICKER_GAP;
    if (!caret || width <= 0 || caret.x < bounds.left - gap || caret.x > bounds.right + gap
      || caret.top >= bounds.bottom + gap || caret.bottom <= bounds.top - gap) return false;
    const below = bounds.bottom - caret.bottom - gap;
    const above = caret.top - bounds.top - gap;
    const opensDown = below >= PROMPT_MENTION_PICKER_HEIGHT || (above < PROMPT_MENTION_PICKER_HEIGHT && below >= above);
    const available = opensDown ? below : above;
    if (available <= 0) return false;
    setReferencePickerLimit(picker, "width", width);
    setReferencePickerLimit(picker, "height", available);
    picker.classList.toggle("is-height-constrained", available < 500);
    const box = picker.getBoundingClientRect();
    const left = Math.max(bounds.left, Math.min(caret.x, bounds.right - box.width));
    picker.style.left = `${left}px`;
    picker.style.top = `${opensDown ? caret.bottom + gap : caret.top - gap - box.height}px`;
    return true;
  }

  function placeReferencePicker(picker, anchor, bounds) {
    const width = bounds.right - bounds.left;
    const height = bounds.bottom - bounds.top;
    const gap = REFERENCE_PICKER_GAP;
    if (width <= 0 || height <= 0 || !anchor.width || !anchor.height ||
      anchor.right <= bounds.left - gap || anchor.left >= bounds.right + gap ||
      anchor.bottom <= bounds.top - gap || anchor.top >= bounds.bottom + gap) return false;
    setReferencePickerLimit(picker, "width", width);
    setReferencePickerLimit(picker, "height", height);
    let box = picker.getBoundingClientRect();
    const horizontal = [
      { side: "right", available: bounds.right - anchor.right - gap },
      { side: "left", available: anchor.left - bounds.left - gap },
    ];
    const vertical = [
      { side: "down", available: bounds.bottom - anchor.bottom - gap },
      { side: "up", available: anchor.top - bounds.top - gap },
    ].sort((a, b) => b.available - a.available);
    const clamp = (value, min, max) => Math.max(min, Math.min(value, max));
    const coordinates = ({ side } = {}) => {
      let left = anchor.left, top = anchor.top;
      if (side === "right") left = anchor.right + gap;
      if (side === "left") left = anchor.left - gap - box.width;
      if (side === "down") top = anchor.bottom + gap;
      if (side === "up") top = anchor.top - gap - box.height;
      return { left: clamp(left, bounds.left, bounds.right - box.width), top: clamp(top, bounds.top, bounds.bottom - box.height) };
    };
    let direction = horizontal.find(option => option.available >= box.width)
      || vertical.find(option => option.available >= box.height);
    if (!direction) {
      // Keep the greatest fraction of the measured panel when every side
      // needs to shrink. The list scrolls before the outer panel does.
      const options = [
        ...vertical.map(option => ({ ...option, dimension: "height", fraction: option.available / box.height })),
        ...horizontal.map(option => ({ ...option, dimension: "width", fraction: option.available / box.width })),
      ].sort((a, b) => b.fraction - a.fraction);
      const style = root.getComputedStyle(picker);
      const chrome = edges => edges.reduce((total, edge) =>
        total + parseFloat(style[`padding${edge}`]) + parseFloat(style[`border${edge}Width`]), 0);
      const minimum = { width: chrome(["Left", "Right"]), height: chrome(["Top", "Bottom"]) };
      direction = options.find(option => option.available > minimum[option.dimension]);
      if (direction) {
        setReferencePickerLimit(picker, direction.dimension, direction.available);
        box = picker.getBoundingClientRect();
      }
    }
    const { left, top } = coordinates(direction);
    picker.style.left = `${left}px`;
    picker.style.top = `${top}px`;
    return true;
  }

  function ensureReferencePicker(state) {
    if (state.referencePicker) return state.referencePicker;
    const external = state.externalPicker;
    const picker = document.createElement("aside");
    picker.id = external?.id || `floraReferencePicker_${state.node.dataset.id}`;
    picker.className = "flora-reference-picker";
    picker.hidden = true;
    picker.setAttribute("aria-label", "选择参考素材");
    picker.innerHTML = `
      <header class="flora-reference-picker-header">
        <strong>添加参考素材</strong>
        <button type="button" class="flora-reference-picker-close" aria-label="关闭素材面板" title="关闭"><i data-lucide="x"></i></button>
      </header>
      <nav class="flora-reference-picker-tabs" role="tablist" aria-label="素材来源">
        <button type="button" role="tab" data-reference-tab="canvas" aria-selected="true">画布</button>
        <button type="button" role="tab" data-reference-tab="asset" aria-selected="false">资产</button>
      </nav>
      <div class="flora-reference-picker-kinds" data-commerce-pick-actions hidden>
        <button type="button" data-commerce-pick-canvas>从画布选择</button>
        <button type="button" data-commerce-pick-selected>使用当前选中素材</button>
      </div>
      <div class="flora-reference-picker-toolbar">
        <div class="flora-reference-picker-kinds" role="group" aria-label="素材类型">
          <button type="button" data-reference-type="all" class="is-active">全部</button>
          <button type="button" data-reference-type="image">图片</button>
          <button type="button" data-reference-type="video">视频</button>
          <button type="button" data-reference-type="audio" hidden>音频</button>
          <button type="button" data-reference-type="text">文本</button>
        </div>
        <label class="flora-reference-picker-search"><i data-lucide="search"></i><input type="search" placeholder="搜索素材" aria-label="搜索素材"></label>
      </div>
      <div class="flora-reference-picker-grid"></div>
      <div class="flora-reference-picker-empty" hidden></div>
      <button type="button" class="flora-reference-picker-upload"><i data-lucide="upload"></i><span>本地上传</span></button>
    `;
    document.body.append(picker);
    const elements = {
      picker,
      title: picker.querySelector(".flora-reference-picker-header strong"),
      close: picker.querySelector(".flora-reference-picker-close"),
      tabs: [...picker.querySelectorAll("[data-reference-tab]")],
      kinds: [...picker.querySelectorAll("[data-reference-type]")],
      search: picker.querySelector("input[type=search]"),
      grid: picker.querySelector(".flora-reference-picker-grid"),
      empty: picker.querySelector(".flora-reference-picker-empty"),
      upload: picker.querySelector(".flora-reference-picker-upload"),
      commerceActions: picker.querySelector("[data-commerce-pick-actions]"),
    };
    state.referencePicker = {
      ...elements,
      tab: "canvas",
      kind: "all",
      query: "",
      items: [],
      loading: false,
      isPaged() { return Boolean(external) || !this.mention && !Number.isInteger(this.commerceSlot); },
      scheduleLoad() {
        if (!this.isPaged()) { void this.load(); return; }
        if (this.loadFrame != null) root.cancelAnimationFrame(this.loadFrame);
        this.loadFrame = root.requestAnimationFrame(() => {
          this.loadFrame = root.requestAnimationFrame(() => {
            this.loadFrame = null;
            if (!this.picker.hidden) void this.load();
          });
        });
      },
      anchor() { return this.mention?.anchor || this.commerceAnchor || this.videoFrameAnchor || state.addReference; },
      isAdded(item) {
        if (external) return external.has(item);
        if (this.mention) return this.mention.editor.has(item);
        if (Number.isInteger(this.commerceSlot) || this.videoFrameSlot) return false;
        return root.CanvasReferenceBridge.isAdded({
          targetNodeId: state.node.dataset.id,
          sourceNodeId: item.sourceNodeId,
          sourcePort: item.sourcePort || "output",
          assetId: item.assetId,
        });
      },
      open() {
        if (this.picker.hidden) {
          const anchor = this.anchor();
          const viewport = document.getElementById("infiniteCanvas");
          if (!anchor?.isConnected || !viewport) return;
          this.picker.style.visibility = "hidden";
          this.picker.hidden = false;
          if (external || state.dialog?.open) {
            if (state.dialog?.open) state.dialog.append(this.picker);
            this.picker.setAttribute("popover", "manual");
            this.picker.showPopover();
          }
          this.placementEvents = new AbortController();
          const options = { signal: this.placementEvents.signal };
          const reposition = () => this.schedulePosition();
          document.addEventListener("pointerdown", outside, { ...options, capture: true });
          root.addEventListener("flora-reference-picker-refresh", refresh, options);
          root.addEventListener("canvas:board-changed", () => this.close(), options);
          root.addEventListener("flora-generation-history-select", refreshCanvas, options);
          root.addEventListener("resize", reposition, options);
          root.visualViewport?.addEventListener("resize", reposition, options);
          root.visualViewport?.addEventListener("scroll", reposition, options);
          if (this.mention) document.addEventListener("scroll", event => {
            if (!this.picker.contains(event.target)) reposition();
          }, { ...options, capture: true, passive: true });
          document.addEventListener("keydown", navigate, { ...options, capture: true });
          if (root.ResizeObserver) {
            this.placementObserver = new root.ResizeObserver(reposition);
            for (const target of [anchor, viewport, state.panel, this.picker].filter(Boolean)) this.placementObserver.observe(target);
          }
        }
        if (this.isPaged()) {
          root.lucide?.createIcons?.({ root: this.picker, attrs: { "aria-hidden": "true", "stroke-width": 1.8 } });
          this.position();
          this.scheduleLoad();
        } else {
          void this.load();
          this.position();
        }
      },
      close() {
        const wasOpen = !this.picker.hidden;
        const previous = this.mention?.previous;
        if (this.picker.hasAttribute("popover")) {
          this.picker.hidePopover();
          this.picker.removeAttribute("popover");
          document.body.append(this.picker);
        }
        elements.picker.hidden = true;
        elements.picker.classList.remove("is-loading");
        this.placementEvents?.abort();
        this.placementEvents = null;
        this.placementObserver?.disconnect();
        this.placementObserver = null;
        if (this.loadFrame != null) root.cancelAnimationFrame(this.loadFrame);
        this.loadFrame = null;
        if (this.scrollFrame != null) root.cancelAnimationFrame(this.scrollFrame);
        this.scrollFrame = null;
        this.loading = false;
        if (this.placementFrame != null) root.cancelAnimationFrame(this.placementFrame);
        this.placementFrame = null;
        this.commerceSlot = null;
        this.commerceAnchor = null;
        this.videoFrameSlot = null;
        this.videoFrameAnchor = null;
        this.mention = null;
        if (previous) {
          Object.assign(this, previous);
          this.title.textContent = "添加参考素材";
          this.kinds.forEach(button => {
            button.hidden = button.dataset.referenceType === "audio";
            button.classList.toggle("is-active", button.dataset.referenceType === this.kind);
          });
          this.tabs[1].textContent = "资产";
          this.tabs.forEach(tab => tab.setAttribute("aria-selected", String(tab.dataset.referenceTab === this.tab)));
          this.search.value = this.query;
          state.referenceInput.accept = "image/*,video/*,audio/*,.txt,.md,.docx,.pdf";
          state.referenceInput.multiple = true;
        }
        this.activeCard = -1;
        if (previous || !elements.grid.classList.contains("is-windowed")) {
          this.items = [];
          this.visibleItems = [];
          this.renderedTab = "";
          elements.grid.replaceChildren();
        }
        elements.picker.classList.remove("is-prompt-mention", "is-height-constrained");
        elements.picker.removeAttribute("role");
        elements.commerceActions.hidden = true;
        if (external && wasOpen) external.onClose?.();
      },
      schedulePosition() {
        if (this.picker.hidden || this.placementFrame != null) return;
        this.placementFrame = root.requestAnimationFrame(() => {
          this.placementFrame = null;
          this.position();
        });
      },
      position() {
        if (this.picker.hidden) return;
        if (this.placementFrame != null) root.cancelAnimationFrame(this.placementFrame);
        this.placementFrame = null;
        const anchor = this.anchor();
        const viewport = document.getElementById("infiniteCanvas");
        if (!anchor?.isConnected || !viewport) { this.close(); return; }
        const visible = this.mention
          ? placePromptMentionPicker(this.picker, external ? external.caret() : getPromptMentionCaret(this.mention), referencePickerBounds())
          : placeReferencePicker(this.picker, anchor.getBoundingClientRect(), referencePickerBounds(viewport));
        this.picker.style.visibility = visible ? "" : "hidden";
        if (visible && this.isPaged() && this.visibleItems?.length) this.renderWindow();
      },
      async load() {
        const bridge = root.CanvasReferenceBridge;
        if (!bridge) return;
        const session = this.placementEvents;
        const tab = this.tab;
        const mention = this.mention;
        const request = {};
        this.loadRequest = request;
        const current = () => this.loadRequest === request && session === this.placementEvents && tab === this.tab;
        const paged = this.isPaged();
        this.loading = true;
        elements.picker.classList.add("is-loading");
        if (paged && this.renderedTab !== tab) {
          this.items = [];
          this.visibleItems = [];
          elements.grid.replaceChildren();
          elements.empty.hidden = false;
          elements.empty.textContent = "正在读取素材…";
        }
        try {
          const canvasItems = (catalog = []) => (external ? external.list(catalog) : bridge.list({ targetNodeId: state.node.dataset.id,
            commerceImages: Number.isInteger(this.commerceSlot), promptMentions: Boolean(mention), catalog })).map(item => ({
              ...item,
              source: "canvas",
            }));
          if (tab === "canvas") {
            this.items = canvasItems();
            if (mention && !external && bridge.promptCatalog) {
              this.render();
              const catalog = await (mention.catalog ||= bridge.promptCatalog(session?.signal));
              if (!current()) return;
              this.items = canvasItems(catalog);
            } else if (paged && bridge.referenceCatalog) {
              this.render({ reset: this.renderedTab !== tab });
              const catalog = await bridge.referenceCatalog(session.signal);
              if (!current()) return;
              if (catalog.length) this.items = canvasItems(catalog);
            }
          } else {
            const scopes = ["mine", "public", "shared"];
            const queryAssets = () => Promise.all(scopes.map(async scope => {
              const response = await fetch(`/api/asset-library?scope=${scope}`, { credentials: "same-origin", cache: "no-store", signal: session?.signal });
              const data = await response.json().catch(() => ({}));
              if (!response.ok) throw new Error(data.error || "资产库读取失败。");
              return Array.isArray(data.entries) ? data.entries : [];
            }));
            if (paged && this.assetCacheSession !== session) {
              this.assetCacheSession = session;
              this.assetRequest = null;
            }
            const pending = paged && this.assetCache?.expires > Date.now() ? this.assetCache.items
              : paged ? (this.assetRequest ||= queryAssets()) : queryAssets();
            let results;
            try { results = await pending; }
            finally { if (this.assetRequest === pending) this.assetRequest = null; }
            if (!current()) return;
            if (paged && this.assetCache?.items !== results) this.assetCache = { items: results, expires: Date.now() + 15000 };
            const seen = new Set();
            this.items = results.flat().map(entry => referencePickerAssetEntry(entry, Boolean(external))).filter(item => {
              if (!item || seen.has(item.id)) return false;
              seen.add(item.id);
              return true;
            }).map(item => {
              const compatibility = external ? { ok: true } : mention ? bridge.promptCompatibility({ targetNodeId: state.node.dataset.id, type: item.type }) : bridge.canAddAsset?.({
                targetNodeId: state.node.dataset.id,
                asset: item,
              }) || { ok: true };
              return {
                ...item,
                compatible: Boolean(compatibility.ok),
                reason: compatibility.ok ? "" : String(compatibility.message || "当前节点不支持此素材。"),
              };
            });
            if (mention && !external) this.items.unshift(...canvasItems().filter(item => item.added));
          }
          this.loading = false;
          this.render({ reset: this.renderedTab !== tab });
          this.renderedTab = tab;
        } catch (error) {
          if (!current()) return;
          this.items = [];
          this.visibleItems = [];
          elements.grid.replaceChildren();
          elements.empty.hidden = false;
          elements.empty.textContent = /[\u4e00-\u9fff]/u.test(error.message) ? error.message : "素材读取失败，请稍后重试。";
          console.warn("Canvas reference picker could not load materials.", error);
        } finally {
          if (current()) {
            this.loading = false;
            elements.picker.classList.remove("is-loading");
          }
        }
      },
      render({ reset = false } = {}) {
        const query = this.query.trim().toLocaleLowerCase("zh-CN");
        const mention = this.mention;
        const type = this.kind;
        const groups = mention && !external && !Number.isInteger(this.commerceSlot) ? promptReferenceGroups(state.node, mention.editor.part) : {};
        const connected = Object.values(groups).flatMap(slots => slots.flatMap((slot, index) => slot && slot.sourceNodeId ? [{
          ...slot, id: `canvas:${slot.sourceNodeId}:${slot.sourcePort || "output"}`,
          source: "canvas", compatible: true, added: true, referencePosition: slot.commerceSlot === undefined ? index + 1 : undefined,
          url: slot.originalUrl || slot.url,
        }] : []));
        const attached = external ? external.connected() : connected;
        const items = [...attached, ...this.items.filter(item => external
          ? !attached.some(ref => ref.id === item.id || ref.assetId && ref.assetId === item.assetId)
          : findPromptReferenceSlot(groups[item.type], item) < 0)];
        const visible = items.filter(item => {
          if (type !== "all" && (item.type === "llm" ? "text" : item.type) !== type) return false;
          const label = item.referencePosition ? `${referencePickerKindLabel(item.type)}${item.referencePosition} ` : "";
          if (query && !`${label}${item.name} ${item.text || ""}`.toLocaleLowerCase("zh-CN").includes(query)) return false;
          if (external) return external.accept(item);
          if (mention) return ["image", "video", "audio", "text"].includes(item.type);
          return (Number.isInteger(this.commerceSlot) || this.videoFrameSlot) ? item.type === "image" : item.compatible !== false;
        });
        if (reset) elements.grid.scrollTop = 0;
        this.visibleItems = visible;
        this.activeCard = -1;
        const addCard = item => {
          if (item.heading) {
            const heading = document.createElement("div");
            heading.className = "flora-reference-picker-section";
            heading.textContent = item.heading;
            return heading;
          }
          const card = document.createElement("button");
          card.type = "button";
          card.className = "flora-reference-picker-item";
          card.dataset.referenceId = item.id;
          card.dataset.referenceType = item.type === "llm" ? "text" : item.type;
          if (external) card.dataset.agentMentionId = item.sourceNodeId || item.id;
          if (item.referencePosition) card.dataset.referencePosition = String(item.referencePosition);
          card.disabled = false;
          if (mention && (!item.compatible || !(item.url || item.text))) {
            card.setAttribute("aria-disabled", "true");
            card.title = item.reason || "该素材没有可读取的内容。";
          }
          const preview = document.createElement("span");
          preview.className = `flora-reference-picker-thumb is-${card.dataset.referenceType}`;
          if (this.isPaged()) {
            const icon = document.createElement("i");
            icon.dataset.lucide = ({ image: "image", text: "text", llm: "text", audio: "audio-lines", video: "video" })[item.type] || "file";
            icon.style.gridArea = "1 / 1";
            preview.append(icon);
            if (item.type === "video" && external?.videoCover) external.videoCover(preview, item);
            else if (item.previewUrl || (item.type === "image" && item.url)) {
              const image = document.createElement("img");
              image.alt = "";
              image.decoding = "async";
              image.loading = "lazy";
              image.style.gridArea = "1 / 1";
              image.style.visibility = "hidden";
              image.addEventListener("load", () => {
                image.style.visibility = "";
                preview.firstElementChild.style.visibility = "hidden";
              });
              image.addEventListener("error", () => {
                image.style.visibility = "hidden";
                preview.firstElementChild.style.visibility = "";
              });
              preview.append(image);
              if (item.previewUrl && (item.previewUrl !== item.url || item.type === "video")) image.src = item.previewUrl;
              else {
                const source = item.url;
                const resources = root.imageResources;
                const cached = resources?.thumbnailCache?.get(source);
                const pending = cached || (source.startsWith("/output/") ? resources?.requestThumbnail(source) : null);
                void Promise.resolve(pending).then(result => {
                  const url = result?.thumbnailUrl;
                  if (this.grid.contains(image) && url
                    && (url !== source || (result.lightweight && result.width > 0 && result.height > 0
                      && Math.max(result.width, result.height) <= 512))) image.src = url;
                });
              }
            }
          } else if (item.type === "image" && item.url) {
            const image = document.createElement("img");
            image.src = item.url;
            image.alt = "";
            image.loading = "lazy";
            preview.append(image);
          } else if (item.type === "video" && item.url && !mention) {
            const video = document.createElement("video");
            video.src = item.url;
            video.preload = "metadata";
            video.muted = true;
            video.playsInline = true;
            preview.append(video);
          } else {
            const icon = document.createElement("i");
            icon.dataset.lucide = ({ text: "text", llm: "text", audio: "audio-lines", video: "video" })[item.type] || "file";
            preview.append(icon);
          }
          const copy = document.createElement("span");
          copy.className = "flora-reference-picker-copy";
          const name = document.createElement("strong");
          name.textContent = item.referencePosition ? `${referencePickerKindLabel(item.type)}${item.referencePosition} · ${item.name || "素材"}`
            : item.name || referencePickerKindLabel(card.dataset.referenceType);
          const meta = document.createElement("small");
          meta.textContent = mention
            ? [referencePickerKindLabel(item.type), this.isAdded(item) ? "已引用" : "", card.title].filter(Boolean).join(" · ")
            : this.isAdded(item) ? "已添加" : referencePickerKindLabel(card.dataset.referenceType);
          if (meta.textContent === "已添加") meta.className = "flora-reference-added";
          if (external && this.isAdded(item)) card.classList.add("is-selected");
          copy.append(name, meta);
          card.append(preview, copy);
          if (mention) card.addEventListener("pointerdown", event => event.preventDefault());
          card.addEventListener("click", () => this.add(item));
          return card;
        };
        this.createCard = addCard;
        elements.grid.classList.toggle("is-windowed", this.isPaged());
        if (external) {
          const current = visible.filter(item => item.added);
          const other = visible.filter(item => !item.added);
          this.visibleItems = [
            ...(current.length ? [{ id: "heading:attached", heading: "已添加素材" }, ...current] : []),
            ...(other.length ? [{ id: "heading:others", heading: this.tab === "canvas" ? "本画布其他素材" : "资产库" }, ...other] : []),
          ];
          this.renderWindow();
        } else if (mention) {
          elements.grid.replaceChildren();
          const heading = label => {
            const title = document.createElement("div");
            title.className = "flora-reference-picker-section";
            title.textContent = label;
            elements.grid.append(title);
          };
          const connected = visible.filter(item => item.added);
          if (connected.length) {
            heading("已连接素材");
            connected.forEach(item => elements.grid.append(addCard(item)));
          }
          heading(this.tab === "canvas" ? "本画布素材" : "资产库");
          const other = visible.filter(item => !item.added);
          if (!other.length) heading("暂无匹配的素材");
          other.forEach(item => elements.grid.append(addCard(item)));
        } else if (this.isPaged()) {
          this.renderWindow();
        } else elements.grid.replaceChildren(...visible.map(addCard));
        elements.empty.hidden = Boolean((mention && !external) || visible.length);
        if ((!mention || external) && !visible.length) {
          const unsupported = this.items.some(item => this.kind !== "all"
            && item.type === this.kind
            && item.compatible === false);
          elements.empty.textContent = this.loading && !this.items.length ? "正在读取素材…"
            : unsupported ? `当前生成节点不支持${referencePickerKindLabel(this.kind)}参考。` : "暂无可引用素材。";
        }
        root.lucide?.createIcons?.({ root: elements.picker, attrs: { "aria-hidden": "true", "stroke-width": 1.8 } });
      },
      renderWindow() {
        const grid = elements.grid;
        const items = this.visibleItems || [];
        if (!items.length) { grid.replaceChildren(); return; }
        const width = grid.clientWidth || this.picker.clientWidth - 24;
        const columns = external || root.matchMedia("(max-width: 600px)").matches ? 1 : Math.max(1, Math.floor((width + 8) / 158));
        // 48px thumbnail + 12px padding + 2px border, plus the existing 8px gap.
        const rowStep = external ? 50 : 70;
        const rows = Math.ceil(items.length / columns);
        const first = Math.min(Math.max(0, rows - 1), Math.max(0, Math.floor(grid.scrollTop / rowStep) - 1));
        const last = Math.min(rows, first + Math.ceil((grid.clientHeight || 330) / rowStep) + 3);
        const cards = new Map([...grid.querySelectorAll("[data-reference-id]")].map(card => [card.dataset.referenceId, card]));
        const children = [];
        const spacer = (side, count) => {
          const element = grid.querySelector(`[data-reference-spacer="${side}"]`) || document.createElement("div");
          element.dataset.referenceSpacer = side;
          element.setAttribute("aria-hidden", "true");
          element.style.gridColumn = "1/-1";
          element.style.height = `${count * rowStep - 8}px`;
          return element;
        };
        if (first) children.push(spacer("start", first));
        for (const item of items.slice(first * columns, last * columns)) {
          const previous = cards.get(item.id);
          const signature = JSON.stringify([item.type, item.name, item.url, item.previewUrl, item.needsHydration,
            item.referencePosition, item.heading, this.isAdded(item)]);
          const card = previous?.referenceSignature === signature ? previous : this.createCard(item);
          card.dataset.referenceId = item.id;
          card.referenceSignature = signature;
          children.push(card);
        }
        if (last < rows) children.push(spacer("end", rows - last));
        const next = new Set(children);
        const changed = grid.children.length !== children.length || children.some((child, index) => child !== grid.children[index]);
        if (changed) {
          const scrollTop = grid.scrollTop;
          for (const child of [...grid.children]) if (!next.has(child)) child.remove();
          children.forEach((child, index) => {
            if (grid.children[index] !== child) grid.insertBefore(child, grid.children[index] || null);
          });
          grid.scrollTop = scrollTop;
          root.lucide?.createIcons?.({ root: grid, attrs: { "aria-hidden": "true", "stroke-width": 1.8 } });
        }
      },
      async add(item) {
        if (external) {
          try {
            if (await external.choose(item) !== false) this.close();
          } catch (error) {
            elements.empty.hidden = false;
            elements.empty.textContent = error.message || "素材添加失败。";
          }
          return;
        }
        if (this.mention) {
          void this.insertMention(item);
          return;
        }
        if (this.isAdded(item)) return;
        if (this.videoFrameSlot) {
          if (item.type !== "image") {
            state.status.textContent = "首尾帧槽位只接受图片。";
            state.status.hidden = false;
            return;
          }
          const slot = this.videoFrameSlot;
          this.videoFrameSlot = null;
          this.videoFrameAnchor = null;
          root.CanvasApiVideoFrames?.setSlot?.(state.node, slot, item);
          this.close();
          return;
        }
        if (Number.isInteger(this.commerceSlot)) {
          if (item.type !== "image") {
            state.status.textContent = "H3 带货素材槽只接受图片。";
            state.status.hidden = false;
            return;
          }
          const slot = this.commerceSlot;
          this.commerceSlot = null;
          root.dispatchEvent(new CustomEvent("flora-h3-commerce-slot-assign", {
            detail: { node: state.node, slot, image: item },
          }));
          this.close();
          return;
        }
        try {
          if (item.source === "canvas") {
            const session = this.placementEvents;
            if (item.needsHydration) {
              await root.CanvasReferenceBridge.hydratePromptSource(state.node.dataset.id, item.sourceNodeId);
              if (session !== this.placementEvents || this.tab !== item.source) return;
            }
            root.CanvasReferenceBridge.add({
              targetNodeId: state.node.dataset.id,
              sourceNodeId: item.sourceNodeId,
              sourcePort: item.sourcePort || "output",
            });
          } else {
            root.CanvasReferenceBridge.addAsset({
              targetNodeId: state.node.dataset.id,
              asset: item,
            });
          }
          if (!this.isAdded(item)) throw new Error("未能建立素材连接，请检查当前生成模式后重试。");
          this.render();
        } catch (error) {
          state.status.textContent = error.message || "素材连接失败。";
          state.status.hidden = false;
        }
      },
      async insertMention(item) {
        const mention = this.mention;
        if (!mention || mention.inserting) return;
        mention.inserting = true;
        try {
          if (!item.compatible || !(item.url || item.text)) throw new Error(item.reason || "该素材没有可读取的内容。");
          const targetNodeId = state.node.dataset.id;
          const bridge = root.CanvasReferenceBridge;
          await bridge.hydratePromptSource(targetNodeId, item.sourceNodeId);
          if (this.mention !== mention) return;
          const reference = item.referencePosition ? item : bridge.pinPromptMaterial({ targetNodeId, item });
          mention.editor.insert(mention.range, reference);
          this.close();
        } catch (error) {
          if (this.mention !== mention) return;
          elements.empty.hidden = false;
          elements.empty.textContent = error.message || "无法引用此素材。";
        } finally { mention.inserting = false; }
      },
    };
    const close = () => state.referencePicker.close();
    const dismiss = () => {
      const mention = state.referencePicker.mention;
      close();
      mention?.editor.restoreSelection(mention.restoreRange);
    };
    const navigate = event => {
      const picker = state.referencePicker;
      if (!picker.mention || event.isComposing) return;
      if (event.key === "Escape") {
        event.preventDefault(); event.stopPropagation();
        dismiss();
      } else if (event.key === "ArrowDown" || event.key === "ArrowUp" || (event.key === "Enter" && picker.activeCard >= 0)) {
        const buttons = [...elements.grid.querySelectorAll(".flora-reference-picker-item:not([aria-disabled])")];
        if (!buttons.length) return;
        event.preventDefault(); event.stopPropagation();
        if (event.key === "Enter") { buttons[picker.activeCard]?.click(); return; }
        const delta = event.key === "ArrowDown" ? 1 : -1;
        picker.activeCard = picker.activeCard < 0 ? (delta > 0 ? 0 : buttons.length - 1)
          : (picker.activeCard + delta + buttons.length) % buttons.length;
        buttons.forEach((button, index) => button.classList.toggle("is-keyboard-active", index === picker.activeCard));
        buttons[picker.activeCard].scrollIntoView({ block: "nearest", inline: "nearest" });
      }
    };
    elements.close.addEventListener("click", dismiss);
    elements.commerceActions.addEventListener("click", event => {
      const slot = state.referencePicker.commerceSlot;
      if (!Number.isInteger(slot)) return;
      if (event.target.closest("[data-commerce-pick-canvas]")) root.CanvasReferenceBridge.pickCommerceImage(state.node, slot);
      else if (event.target.closest("[data-commerce-pick-selected]")) root.CanvasReferenceBridge.useSelectedCommerceImage(state.node, slot);
      else return;
      close();
    });
    elements.upload.addEventListener("click", () => {
      if (external) { external.upload(); return; }
      const slot = state.referencePicker.commerceSlot;
      if (Number.isInteger(slot)) {
        state.node.querySelector(`.canvas-h3-commerce-slot[data-slot="${slot}"] input[type=file]`)?.click();
        state.referencePicker.close();
        return;
      }
      if (state.referencePicker.videoFrameSlot) {
        const frameSlot = state.referencePicker.videoFrameSlot;
        state.referencePicker.close();
        triggerVideoFrameUpload(state, frameSlot);
        return;
      }
      state.referenceInput?.click();
    });
    elements.tabs.forEach(tab => tab.addEventListener("click", () => {
      if (state.referencePicker.tab === tab.dataset.referenceTab) return;
      state.referencePicker.tab = tab.dataset.referenceTab;
      elements.tabs.forEach(item => item.setAttribute("aria-selected", String(item === tab)));
      void state.referencePicker.load();
    }));
    elements.kinds.forEach(kind => kind.addEventListener("click", () => {
      state.referencePicker.kind = kind.dataset.referenceType;
      elements.kinds.forEach(item => item.classList.toggle("is-active", item === kind));
      state.referencePicker.render({ reset: true });
    }));
    elements.search.addEventListener("input", () => {
      state.referencePicker.query = elements.search.value;
      state.referencePicker.render({ reset: true });
    });
    elements.grid.addEventListener("scroll", () => {
      const picker = state.referencePicker;
      if (!picker.isPaged() || picker.picker.hidden || picker.scrollFrame != null) return;
      picker.scrollFrame = root.requestAnimationFrame(() => {
        picker.scrollFrame = null;
        picker.renderWindow();
      });
    }, { passive: true });
    const outside = event => {
      if (
        elements.picker.hidden
        || elements.picker.contains(event.target)
        || state.addReference?.contains?.(event.target)
        || external?.anchor.contains(event.target)
        || (state.referencePicker.mention && state.referencesView?.contains(event.target))
        || state.referencePicker.mention?.anchor?.closest?.(".flora-prompt-mention-trigger")?.contains(event.target)
        || state.referencePicker.commerceAnchor?.contains(event.target)
        || state.referencePicker.videoFrameAnchor?.contains(event.target)
        || (event.button === 1 && event.target.closest?.("#infiniteCanvas"))
      ) return;
      close();
    };
    const refresh = event => {
      if (external) return;
      if (event.detail?.nodeId === state.node.dataset.id && !elements.picker.hidden) state.referencePicker.load();
    };
    const refreshCanvas = () => {
      const picker = state.referencePicker;
      if (picker.isPaged() && picker.tab === "canvas") picker.scheduleLoad();
    };
    const assetsChanged = () => {
      const picker = state.referencePicker;
      picker.assetCache = null;
      picker.assetRequest = null;
      if (!picker.picker.hidden && picker.tab === "asset") picker.scheduleLoad();
    };
    root.addEventListener("ai-os-assets-changed", assetsChanged);
    root.addEventListener("ai-os-session", assetsChanged);
    state.cleanups.push(() => {
      root.removeEventListener("ai-os-assets-changed", assetsChanged);
      root.removeEventListener("ai-os-session", assetsChanged);
      close();
      elements.picker.remove();
    });
    return state.referencePicker;
  }

  function createAgentReferencePicker(options) {
    const picker = ensureReferencePicker({ externalPicker: options, panel: options.anchor.closest(".canvas-agent-panel"), cleanups: [] });
    return {
      open({ query = "", atCaret = true } = {}) {
        const newlyOpened = picker.picker.hidden;
        const needsQuery = picker.query !== query;
        if (newlyOpened) {
          picker.picker.classList.add("is-prompt-mention", "is-agent-reference-picker");
          picker.picker.setAttribute("role", "dialog");
          picker.title.textContent = atCaret ? "引用素材" : "添加素材";
          picker.tabs[1].textContent = "资产库";
          for (const button of picker.kinds) button.hidden = false;
        }
        picker.mention = { anchor: options.anchor, editor: { restoreSelection: options.restoreSelection } };
        if (needsQuery) {
          picker.query = query;
          picker.search.value = query;
        }
        if (newlyOpened) picker.open();
        else {
          if (needsQuery) picker.render({ reset: true });
          picker.schedulePosition();
        }
      },
      close: () => picker.close(),
      refresh: () => { if (!picker.picker.hidden) picker.render(); },
      reload: () => { if (!picker.picker.hidden) picker.scheduleLoad(); },
      reposition: () => picker.schedulePosition(),
      contains: target => picker.picker.contains(target),
      isOpen: () => !picker.picker.hidden,
    };
  }

  function addReferenceControl(state) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "flora-generator-add-reference";
    button.setAttribute("aria-label", "添加参考素材");
    button.title = "添加参考素材";
    const icon = document.createElement("i");
    icon.dataset.lucide = "plus";
    icon.setAttribute("aria-hidden", "true");
    button.append(icon);

    const input = document.createElement("input");
    input.type = "file";
    input.className = "flora-generator-reference-input";
    input.accept = "image/*,video/*,audio/*,.txt,.md,.docx,.pdf";
    input.multiple = true;
    input.hidden = true;
    input.setAttribute("aria-label", "选择参考素材");
    state.referenceArea.append(button, input);
    state.addReference = button; state.referenceInput = input;
    const openPicker = (event) => {
      event.stopPropagation();
      const picker = ensureReferencePicker(state);
      if (picker.mention) {
        picker.close();
      }
      picker.open();
    };
    const upload = (event) => {
      event.stopPropagation();
      const files = Array.from(input.files || []);
      input.value = "";
      const picker = state.referencePicker;
      const mention = picker?.mention;
      if (files.length) root.dispatchEvent(new CustomEvent("flora-generator-reference-upload", {
        detail: { node: state.node, files, ...(mention ? { promptMention: image => {
          if (picker.mention !== mention || !state.node.isConnected) return;
          mention.editor.insert(mention.range, image);
          picker.close();
        } } : {}) },
      }));
    };
    button.addEventListener("click", openPicker);
    input.addEventListener("change", upload);
    state.cleanups.push(() => button.removeEventListener("click", openPicker));
    state.cleanups.push(() => input.removeEventListener("change", upload));
  }

  function findPromptClipboardReferences(text) {
    const pattern = /(?:(?<![\p{Script=Latin}_/@])@?(图片|图|视频|音频|文本)[ \t\u00a0\u3000]*([1-9]\d*|[零〇一二两三四五六七八九十百千万亿]+(?![零〇一二两三四五六七八九十百千万亿]))(?![张幅共些]|方面)|(?<![\p{Script=Latin}\p{Nd}_/@])@?(image|video|audio|text)[ \t\u00a0\u3000]+([1-9]\d*))(?![\p{Script=Latin}\p{Nd}_]|\.[a-z\d])/giu;
    return [...text.matchAll(pattern)].flatMap(match => {
      const type = ({ 图: "image", 图片: "image", 视频: "video", 音频: "audio", 文本: "text" })[match[1]] || match[3].toLowerCase();
      const numeral = (match[2] || match[4]).replace(/两/g, "二");
      const digits = "一二三四五六七八九";
      const han = /^(?:([一二三四五六七八九])?十([一二三四五六七八九])?|([一二三四五六七八九]))$/.exec(numeral);
      const digit = value => value ? digits.indexOf(value) + 1 : 0;
      const position = han ? (han[3] ? digit(han[3]) : (digit(han[1]) || 1) * 10 + digit(han[2])) : Number(numeral);
      return Number.isSafeInteger(position) ? [{ type, text: match[0], offset: match.index, position }] : [];
    });
  }

  function exportPromptClipboardText(text) {
    return text.replace(/@(图(?:片)?|视频|音频|文本)([1-9]\d*)(?![\p{Script=Latin}\p{Nd}_])/gu,
      (_token, label, position) => `${label === "图片" ? "图" : label}${position}`);
  }

  function formatPromptReferenceLabel(type, position) {
    return `@${referencePickerKindLabel(type)}${position}`;
  }

  function promptReferenceGroups(node, part = "") {
    return Object.fromEntries(REFERENCE_TYPES.map(({ key }) => [key, root.getCanvasPromptReferenceSlots(node, key, part)]));
  }

  function findPromptReferenceSlot(slots, item) {
    if (!slots?.length) return -1;
    if (item.type === "image") return root.getCanvasImageReferenceSlotIndex(slots, item);
    return slots.findIndex(slot => slot.sourceNodeId === item.sourceNodeId
      && (slot.sourcePort || "output") === (item.sourcePort || "output") && (!item.url || slot.url === item.url || slot.originalUrl === item.url));
  }

  function setPromptReferencePreview(container, type, item) {
    const url = type === "image" ? item?.previewUrl || item?.url : type === "video" || type === "audio"
      ? item?.previewUrl || item?.posterUrl || item?.thumbnailUrl : "";
    const valid = /^(?:\/[^/]|https?:\/\/|data:image\/|blob:)/i.test(url || "");
    if (valid || type === "image") {
      const image = container.querySelector("img") || document.createElement("img");
      image.alt = "";
      image.draggable = false;
      if (valid && image.getAttribute("src") !== url) image.src = url;
      if (!valid) image.removeAttribute("src");
      if (!image.parentNode) container.replaceChildren(image);
    } else {
      container.textContent = ({ audio: "♪", video: "▶", text: "T" })[type] || "";
    }
    container.setAttribute("aria-hidden", "true");
  }

  function createPromptReferenceChip(type, label, preview, renderPreview = setPromptReferencePreview) {
    const chip = document.createElement("span");
    chip.className = "flora-prompt-mention-chip";
    const thumbnail = document.createElement("span");
    thumbnail.className = "flora-prompt-mention-icon";
    renderPreview(thumbnail, type, preview);
    const text = document.createElement("span");
    text.className = "flora-prompt-mention-label";
    text.textContent = label;
    chip.append(thumbnail, text);
    return chip;
  }

  function createPromptMentionEditor(state, source, part = "") {
    const editor = document.createElement("div");
    editor.className = "flora-prompt-mention-editor";
    editor.contentEditable = "true";
    editor.setAttribute("role", "textbox");
    editor.setAttribute("aria-label", part ? `H3 带货提示词 ${part.toUpperCase()}` : "提示词");
    editor.setAttribute("aria-multiline", "true");
    editor.dataset.placeholder = source.placeholder || "输入本次生成要求";
    const button = document.createElement("button");
    button.className = "flora-prompt-mention-trigger";
    button.type = "button";
    button.textContent = "@";
    button.title = "@ 引用素材";
    button.setAttribute("aria-label", "@ 引用素材");
    button.setAttribute("aria-haspopup", "dialog");
    if (!part) state.mentionButton = button;
    source.classList.add("is-native-for-mentions");
    source.after(editor);
    if (part) {
      button.setAttribute("aria-label", `引用素材 ${part.toUpperCase()}`);
      source.parentElement.append(button);
    } else state.settings.insertBefore(button, state.visualPresetHost);
    const copyButton = document.createElement("button");
    copyButton.className = "flora-prompt-copy";
    copyButton.type = "button";
    copyButton.title = "复制提示词";
    copyButton.setAttribute("aria-label", "复制提示词");
    copyButton.innerHTML = '<i data-lucide="copy" aria-hidden="true"></i>';
    if (!part && !state.node.dataset.photoFidelity) button.before(copyButton);
    const warning = document.createElement("small");
    warning.className = "flora-prompt-mention-warning";
    warning.setAttribute("role", "status");
    warning.hidden = true;
    editor.after(warning);
    const listeners = new AbortController();
    const options = { signal: listeners.signal };
    const tokens = () => [...editor.querySelectorAll(".flora-prompt-mention-chip")];
    let lastText, lastMentions, lastDraft, lastPreviews, savedRange, composing = false;
    let copyMenu;
    const reference = chip => JSON.parse(chip.dataset.image);
    const followsImageOutput = item => item.type === "image" && item.pendingOutput === true
      && item.requiresConnection === true && !item.url;
    const syncOutputPreview = (chip, item) => {
      const image = chip?.querySelector(".flora-prompt-mention-icon img");
      if (!image) return;
      const resolved = root.resolveCanvasPromptImage?.(state.node, item);
      const url = resolved?.previewUrl || resolved?.url || "";
      if (/^(?:\/[^/]|https?:\/\/|data:image\/|blob:)/i.test(url)) {
        if (image.getAttribute("src") !== url) image.src = url;
      } else if (image.hasAttribute("src")) {
        image.removeAttribute("src");
      }
    };
    const showUnbound = (text, mentions, referenceMessage) => {
      const positioned = mentions.filter(item => item.referencePosition);
      const clipboardRefs = state.node.dataset.photoFidelity ? [] : findPromptClipboardReferences(text);
      const groups = positioned.length || clipboardRefs.length ? promptReferenceGroups(state.node, part) : {};
      const slotFor = item => root.getCanvasPositionedPromptSlot(state.node, item, groups[item.type]);
      const bound = new Set(mentions.map(item => item.offset));
      const missing = clipboardRefs.filter(item => !bound.has(item.offset) && !slotFor(item));
      const unsupported = missing.filter(item => !root.CanvasReferenceBridge.promptCompatibility({
        targetNodeId: state.node.dataset.id, type: item.type,
      }).ok);
      const missingOffsets = new Set(missing.map(item => item.offset));
      const unbound = (root.findUnboundCanvasPromptMentions?.(text, mentions) || []).filter(match => !missingOffsets.has(match.index));
      const invalid = [...new Set(positioned.filter(item => !slotFor(item)).map(item => item.label))];
      const moved = [...new Set(positioned.filter(item => slotFor(item) && slotFor(item).key !== item.key).map(item => item.label))];
      const missingLabels = [...new Set(missing.filter(item => !unsupported.includes(item)).map(item => item.text))];
      const message = [referenceMessage, invalid.length && `${invalid.join("、")} 的素材位置已失效，请重新引用。`,
        moved.length && `${moved.join("、")} 已随素材区位置更新。`,
        missingLabels.length && `${missingLabels.join("、")} 缺少对应素材。`,
        unsupported.length && `当前节点或模式不支持 ${[...new Set(unsupported.map(item => item.text))].join("、")} 所对应的素材类型。`,
        unbound.length && `${[...new Set(unbound.map(match => match[0]))].join("、")} 未绑定素材`].filter(Boolean).join(" ");
      warning.hidden = !message;
      warning.textContent = message;
    };
    const syncPositionedPreviews = (mentions, chips) => {
      if (!mentions.some(item => item.referencePosition)) return;
      const groups = promptReferenceGroups(state.node, part);
      mentions.forEach((item, index) => {
        if (!item.referencePosition) return;
        const chip = chips[index];
        const slot = root.getCanvasPositionedPromptSlot(state.node, item, groups[item.type]);
        chip.classList.toggle("is-invalid-reference", !slot);
        chip.title = slot?.name || `${item.label} 的素材位置已失效`;
        setPromptReferencePreview(chip.querySelector(".flora-prompt-mention-icon"), item.type, slot);
      });
    };
    const createChip = (image, label, preview = image) => {
      const chip = createPromptReferenceChip(image.type, label, preview);
      chip.contentEditable = "false";
      chip.dataset.image = JSON.stringify(image);
      chip.dataset.mentionLabel = label;
      chip.title = preview?.name || (preview ? referencePickerKindLabel(image.type) : `${label} 未绑定素材`);
      return chip;
    };
    const selectionRange = () => {
      const selection = root.getSelection();
      const range = selection.rangeCount ? selection.getRangeAt(0) : null;
      return range && editor.contains(range.commonAncestorContainer) ? range.cloneRange() : null;
    };
    const atEnd = () => {
      const range = document.createRange();
      range.selectNodeContents(editor);
      range.collapse(false);
      return range;
    };
    const clean = text => text.replace(/\u200b/g, "").replace(/\u00a0/g, " ");
    const walkPrompt = (container, onText, onChip) => {
      const walk = node => {
        if (node.nodeType === Node.TEXT_NODE) { onText(clean(node.data)); return; }
        if (node.nodeName === "BR") {
          // Chromium inserts a placeholder BR for the final empty text line.
          if (node.nextSibling || node.parentNode === container && node.previousSibling?.nodeName !== "BR") onText("\n");
          return;
        }
        if (node.classList?.contains("flora-prompt-mention-chip")) { onChip(node); return; }
        if ((node.nodeName === "DIV" || node.nodeName === "P") && node !== container && node.previousSibling) onText("\n");
        node.childNodes.forEach(walk);
      };
      walk(container);
    };
    const serializeClipboard = container => {
      let text = "";
      walkPrompt(container, value => { text += value; }, chip => { text += exportPromptClipboardText(chipLabel(chip)); });
      return text;
    };
    const syncFromSource = () => {
      const mentions = root.readCanvasPromptMentions(state.node, source.value, part);
      const mentionsValue = mentions.length ? JSON.stringify(mentions) : "";
      const draft = root.getCanvasPromptMentionDraftKey(state.node, part);
      const photoState = !part && root.getCanvasPhotoPromptReferenceState?.(state.node, mentions);
      const previews = photoState ? JSON.stringify([photoState.message, photoState.mentions]) : "";
      if (source.value === lastText && mentionsValue === lastMentions && draft === lastDraft && previews === lastPreviews) {
        syncPositionedPreviews(mentions, tokens());
        showUnbound(lastText, mentions, photoState?.message);
        if (!part && !photoState && mentions.some(followsImageOutput)) {
          const chips = tokens();
          mentions.forEach((item, index) => {
            if (followsImageOutput(item)) syncOutputPreview(chips[index], item);
          });
        }
        return;
      }
      lastText = source.value;
      lastMentions = mentionsValue;
      lastDraft = draft;
      lastPreviews = previews;
      const fragment = document.createDocumentFragment();
      let offset = 0;
      for (const [index, entry] of mentions.entries()) {
        const { offset: start, label, ...image } = entry;
        const preview = photoState?.mentions?.[index] || photoState?.previews?.get(label);
        const chip = createChip(image, label, preview);
        if (!part && !photoState && followsImageOutput(image)) syncOutputPreview(chip, image);
        fragment.append(lastText.slice(offset, start), chip);
        offset = start + label.length;
      }
      fragment.append(lastText.slice(offset));
      editor.replaceChildren(fragment);
      syncPositionedPreviews(mentions, tokens());
      savedRange = null;
      showUnbound(lastText, mentions, photoState?.message);
    };
    const save = () => {
      let value = "";
      const indices = new Map();
      const mentions = [];
      const previous = JSON.parse(lastMentions || "[]");
      const locked = Boolean(state.node.dataset.photoFidelity);
      const numbered = [...previous].sort((left, right) => Number(left.label.match(/\d+$/)[0]) - Number(right.label.match(/\d+$/)[0]));
      const identity = item => item.url || `${item.sourceNodeId}:${item.sourcePort}`;
      const visible = new Set(tokens().map(chip => reference(chip)).map(item => `${item.type}:${identity(item)}`));
      const numberFor = item => {
        if (part && Number.isInteger(item.commerceSlot)) return item.commerceSlot + 1;
        if (!indices.has(item.type)) indices.set(item.type, new Map());
        const group = indices.get(item.type);
        const id = identity(item);
        if (!group.has(id)) group.set(id, group.size + 1);
        return group.get(id);
      };
      for (const item of numbered) {
        if (visible.has(`${item.type}:${identity(item)}`)) numberFor(item);
      }
      walkPrompt(editor, text => { value += text; }, node => {
        const image = reference(node);
        const previousLabel = chipLabel(node);
        const prefix = image.type === "image" && state.node.dataset.floraKind !== "video-api" && !previousLabel.startsWith("@图片") ? "图" : referencePickerKindLabel(image.type);
        const preserve = image.referencePosition || root.usesCanvasImageReferencePositions(state.node) && image.type === "image"
          || previous.some(entry => entry.type === image.type && entry.label === previousLabel && identity(entry) === identity(image));
        const label = locked || preserve ? previousLabel : `@${prefix}${part ? image.commerceSlot + 1 : numberFor(image)}`;
        mentions.push({ ...image, label, offset: value.length });
        const caption = node.querySelector(".flora-prompt-mention-label");
        if (caption.textContent !== label) caption.firstChild.nodeValue = label;
        value += label;
      });
      lastText = value;
      lastMentions = mentions.length ? JSON.stringify(mentions) : "";
      root.setCanvasPromptMentions(state.node, mentions, part);
      source.value = value;
      showUnbound(value, mentions, !part && root.getCanvasPhotoPromptReferenceState?.(state.node, mentions)?.message);
      syncPositionedPreviews(mentions, tokens());
      // The native draft must be current before connection updates refresh the composer.
      source.dispatchEvent(new Event("input", { bubbles: true }));
      if (!locked) {
        try { root.syncCanvasPromptMentionConnections(state.node, previous, mentions, part); }
        catch (error) {
          warning.hidden = false;
          warning.textContent = error.message || "素材连线未能更新，请重新引用。";
        }
      }
    };
    const chipLabel = chip => chip.dataset.mentionLabel || chip.textContent;
    const controller = {
      element: editor,
      part,
      has: item => tokens().some(chip => {
        const image = reference(chip);
        if (image.referencePosition) return image.type === item.type && image.referencePosition === item.referencePosition;
        return item.source === "asset" ? image.assetId === item.assetId
          : image.sourceNodeId === item.sourceNodeId && (image.sourcePort || "output") === (item.sourcePort || "output")
            && image.url === item.url;
      }),
      insert(range, image) {
        if (!range || !editor.contains(range.commonAncestorContainer)) throw new Error("光标位置已变更，请重新打开素材面板。");
        const positioned = !part && image.type === "image" && root.usesCanvasImageReferencePositions(state.node);
        const bridge = root.CanvasReferenceBridge;
        const targetNodeId = state.node.dataset.id;
        let added = false;
        let number = image.referencePosition || 1;
        if (positioned && !image.referencePosition) {
          let slots = root.getCanvasImageReferenceSlots(state.node);
          let index = root.getCanvasImageReferenceSlotIndex(slots, image);
          if (index < 0 && !bridge.isAdded({ targetNodeId, sourceNodeId: image.sourceNodeId, sourcePort: image.sourcePort })) {
            bridge.add({ targetNodeId, sourceNodeId: image.sourceNodeId, sourcePort: image.sourcePort });
            added = true;
            slots = root.getCanvasImageReferenceSlots(state.node);
            index = root.getCanvasImageReferenceSlotIndex(slots, image);
          }
          if (index >= 0) {
            const slot = slots[index];
            number = index + 1;
            image = { ...slot, url: slot.originalUrl || slot.url, referencePosition: number };
          } else {
            const entries = tokens().map(chip => ({ ...reference(chip), label: chipLabel(chip) })).filter(item => item.type === "image");
            const prior = entries.find(item => !item.referencePosition && item.url === image.url && item.sourceNodeId === image.sourceNodeId);
            number = prior ? Number(prior.label.match(/\d+$/)[0]) : entries.reduce((slot, item) => Math.max(slot, Number(item.label.match(/\d+$/)[0]) + 1), 1);
          }
        } else if (!part && !image.referencePosition && !image.resultId
          && !state.node.dataset.photoFidelity && !state.node.dataset.productionOwner) {
          let slots = root.getCanvasPromptReferenceSlots(state.node, image.type);
          let index = findPromptReferenceSlot(slots, image);
          const materialLimit = typeof root.canvasPromptMaterialLimit === "function"
            ? root.canvasPromptMaterialLimit(state.node, image.type)
            : Infinity;
          if (index < 0 && Number.isFinite(materialLimit) && slots.length >= materialLimit) {
            const typeLabel = referencePickerKindLabel(image.type);
            throw new Error(
              state.node.dataset.floraKind === "video-api" && image.type === "image" && materialLimit <= 1
                ? "当前视频模型仅支持 1 张首帧参考图，请先替换首帧素材或切换支持多模态参考的模型。"
                : `当前模型最多支持 ${materialLimit} 项${typeLabel}参考，请先断开或替换已有素材。`,
            );
          }
          if (index < 0 && !bridge.isAdded({ targetNodeId, sourceNodeId: image.sourceNodeId, sourcePort: image.sourcePort })) {
            bridge.add({ targetNodeId, sourceNodeId: image.sourceNodeId, sourcePort: image.sourcePort });
            added = true;
            slots = root.getCanvasPromptReferenceSlots(state.node, image.type);
            index = findPromptReferenceSlot(slots, image);
          }
          if (index >= 0) {
            const slot = slots[index];
            number = index + 1;
            image = { ...slot, url: slot.originalUrl || slot.url, referencePosition: number };
          }
        }
        editor.focus({ preventScroll: true });
        const selection = root.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        const connected = root.CanvasReferenceBridge.isAdded({
          targetNodeId: state.node.dataset.id, sourceNodeId: image.sourceNodeId, sourcePort: image.sourcePort,
        });
        const existing = [...tokens().map(reference), ...root.getCanvasOtherAudioMentions(state.node)];
        const ownsConnection = part ? image.ownsConnection : added || (!image.referencePosition && (existing.some(bound => {
          return bound.ownsConnection && bound.sourceNodeId === image.sourceNodeId && bound.sourcePort === image.sourcePort;
        }) || !connected));
        const chip = createChip({ ...image, ...(!part ? { requiresConnection: true } : {}), ...(ownsConnection ? { ownsConnection: true } : {}) },
          state.node.dataset.photoFidelity && image.type === "image" ? "@图1" : `@${referencePickerKindLabel(image.type)}${number}`);
        chip.dataset.insertion = root.createId();
        // One native edit transaction preserves the editor's undo/redo history.
        if (!document.execCommand("insertHTML", false, chip.outerHTML + "&#8203;")) {
          if (added) bridge.remove({ targetNodeId, sourceNodeId: image.sourceNodeId, sourcePort: image.sourcePort });
          throw new Error("无法在当前光标位置插入素材。");
        }
        const inserted = editor.querySelector(`[data-insertion="${chip.dataset.insertion}"]`);
        if (inserted) {
          const after = document.createRange();
          if (inserted.nextSibling?.nodeType === Node.TEXT_NODE && inserted.nextSibling.data.startsWith("\u200b")) {
            after.setStart(inserted.nextSibling, 1);
          } else {
            after.setStartAfter(inserted);
          }
          after.collapse(true);
          selection.removeAllRanges();
          selection.addRange(after);
          savedRange = after.cloneRange();
        }
      },
      restoreSelection(range) {
        editor.focus({ preventScroll: true });
        if (!editor.contains(range.commonAncestorContainer)) return;
        const selection = root.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        savedRange = range.cloneRange();
      },
      sync: syncFromSource,
      dispose() {
        listeners.abort();
        source.classList.remove("is-native-for-mentions");
        editor.remove();
        warning.remove();
        button.remove();
        copyButton.remove();
        copyMenu?.remove();
        if (!part) state.mentionButton = null;
      },
    };
    const open = (anchor, range, restoreRange = range) => {
      const picker = ensureReferencePicker(state);
      picker.close();
      const caret = restoreRange.cloneRange();
      caret.collapse(false);
      if (anchor === button) {
        const box = caret.getBoundingClientRect();
        const view = editor.getBoundingClientRect();
        if (box.height && view.height && editor.offsetHeight) {
          const clipped = box.top < view.top ? box.top - view.top : Math.max(0, box.bottom - view.bottom);
          if (clipped) editor.scrollTop += clipped * editor.offsetHeight / view.height;
        }
      }
      picker.mention = { anchor, range, restoreRange, caret, editor: controller, previous: { tab: picker.tab, kind: picker.kind, query: picker.query } };
      picker.picker.classList.add("is-prompt-mention");
      picker.picker.setAttribute("role", "dialog");
      picker.title.textContent = "引用素材";
      picker.tabs[1].textContent = "资产库";
      picker.tab = "canvas"; picker.kind = "all"; picker.query = ""; picker.search.value = "";
      picker.tabs.forEach(tab => tab.setAttribute("aria-selected", String(tab.dataset.referenceTab === "canvas")));
      picker.kinds.forEach(kind => {
        kind.hidden = kind.dataset.referenceType === "text"
          && !root.CanvasReferenceBridge.promptCompatibility({ targetNodeId: state.node.dataset.id, type: "text" }).ok;
        kind.classList.toggle("is-active", kind.dataset.referenceType === "all");
      });
      state.referenceInput.accept = ["image", "video", "audio", "text"].filter(type =>
        root.CanvasReferenceBridge.promptCompatibility({ targetNodeId: state.node.dataset.id, type }).ok)
        .map(type => type === "text" ? ".txt,.md,.docx,.pdf" : `${type}/*`).join(",");
      state.referenceInput.multiple = false;
      picker.open();
    };
    const openAtCaret = () => {
      const range = selectionRange();
      if (range?.collapsed && range.startContainer.nodeType === Node.TEXT_NODE
        && range.startOffset > 0 && range.startContainer.data[range.startOffset - 1] === "@") {
        const caret = range.cloneRange();
        range.setStart(range.startContainer, range.startOffset - 1);
        open(editor, range, caret);
        return true;
      }
      return false;
    };
    editor.addEventListener("input", event => {
      savedRange = selectionRange();
      save();
      if (composing || event.isComposing) return;
      if (event.data === "@" && openAtCaret()) return;
      if (state.referencePicker?.mention && event.inputType !== "insertHTML") {
        state.referencePicker.close();
      }
    }, options);
    editor.addEventListener("compositionstart", () => { composing = true; }, options);
    editor.addEventListener("compositionend", event => {
      composing = false;
      save();
      if (event.data === "@") openAtCaret();
    }, options);
    editor.addEventListener("focusout", () => { savedRange = selectionRange() || savedRange; }, options);
    editor.addEventListener("paste", event => {
      if (!event.clipboardData) return;
      event.preventDefault();
      const text = event.clipboardData.getData("text/plain").replace(/\r\n?/g, "\n");
      if (!text) return;
      const groups = promptReferenceGroups(state.node, part);
      const matches = findPromptClipboardReferences(text).filter(item => groups[item.type]?.[item.position - 1]);
      if (state.referencePicker?.mention?.editor === controller) state.referencePicker.close();
      if (!matches.length) { document.execCommand("insertText", false, text); return; }
      const fragment = document.createElement("div");
      const appendText = value => value.split("\n").forEach((line, index) => {
        if (index) fragment.append(document.createElement("br"));
        fragment.append(line);
      });
      let offset = 0;
      for (const match of matches) {
        const slot = groups[match.type][match.position - 1];
        appendText(text.slice(offset, match.offset));
        fragment.append(createChip({ ...slot, url: slot.originalUrl || slot.url,
          ...(part ? {} : { referencePosition: match.position, requiresConnection: true }) },
          formatPromptReferenceLabel(match.type, match.position)), "\u200b");
        offset = match.offset + match.text.length;
      }
      appendText(text.slice(offset));
      if (text.endsWith("\n")) fragment.append("\u200b");
      if (!document.execCommand("insertHTML", false, fragment.innerHTML)) document.execCommand("insertText", false, text);
    }, options);
    const handleCopy = event => {
      const range = selectionRange();
      if (!range || range.collapsed || !event.clipboardData) return;
      event.preventDefault();
      event.clipboardData.setData("text/plain", serializeClipboard(range.cloneContents()));
      if (event.type === "cut") document.execCommand("delete");
    };
    editor.addEventListener("copy", handleCopy, options);
    editor.addEventListener("cut", handleCopy, options);
    const writeClipboard = async range => {
      const text = serializeClipboard(range ? range.cloneContents() : editor);
      if (!text) return;
      try {
        if (root.navigator.clipboard?.writeText) await root.navigator.clipboard.writeText(text);
        else {
          const previous = selectionRange() || savedRange || atEnd();
          const all = document.createRange();
          all.selectNodeContents(editor);
          controller.restoreSelection(range || all);
          const copied = document.execCommand("copy");
          controller.restoreSelection(previous);
          if (!copied) throw new Error("无法写入剪贴板");
        }
        root.setCanvasStatus?.("已复制提示词。");
      } catch {
        root.setCanvasStatus?.("复制失败，请选中提示词后复制。");
      }
    };
    copyButton.addEventListener("pointerdown", event => event.preventDefault(), options);
    copyButton.addEventListener("click", event => {
      event.stopPropagation();
      void writeClipboard();
    }, options);
    editor.addEventListener("contextmenu", event => {
      event.stopPropagation();
      const range = selectionRange();
      if (!range || range.collapsed) return;
      event.preventDefault();
      if (state.referencePicker?.mention?.editor === controller) state.referencePicker.close();
      copyMenu?.remove();
      copyMenu = document.createElement("div");
      copyMenu.className = "flora-reference-picker flora-prompt-copy-menu";
      copyMenu.setAttribute("popover", "auto");
      const action = document.createElement("button");
      action.type = "button";
      action.className = "flora-reference-picker-upload";
      action.textContent = "复制";
      copyMenu.append(action);
      (state.dialog?.open ? state.dialog : document.body).append(copyMenu);
      copyMenu.style.visibility = "hidden";
      copyMenu.showPopover();
      const box = copyMenu.getBoundingClientRect();
      const bounds = referencePickerBounds();
      copyMenu.style.left = `${Math.max(bounds.left, Math.min(event.clientX, bounds.right - box.width))}px`;
      copyMenu.style.top = `${Math.max(bounds.top, Math.min(event.clientY, bounds.bottom - box.height))}px`;
      copyMenu.style.visibility = "";
      action.addEventListener("pointerdown", down => down.preventDefault());
      action.addEventListener("click", () => {
        copyMenu.hidePopover();
        controller.restoreSelection(range);
        void writeClipboard(range);
      }, { once: true });
    }, options);
    editor.addEventListener("drop", event => event.preventDefault(), options);
    source.addEventListener("input", syncFromSource, options);
    button.addEventListener("pointerdown", event => { event.preventDefault(); }, options);
    button.addEventListener("click", event => {
      event.stopPropagation();
      if (state.referencePicker?.mention?.anchor === button) { state.referencePicker.close(); return; }
      open(button, selectionRange() || savedRange || atEnd());
    }, options);
    syncFromSource();
    return controller;
  }

  function syncPromptMentionEditor(state) {
    const source = state.sources?.prompt;
    const supported = source instanceof HTMLTextAreaElement && !source.hidden
      && state.node.dataset.uploadOnly !== "true" && !state.node.dataset.productionWorkflow
      && state.node.dataset.minimaxH3Model !== "h3-commerce"
      && state.node.querySelector(".canvas-port-input");
    if (state.mentionSource !== (supported ? source : null)) {
      if (state.referencePicker?.mention) state.referencePicker.close();
      state.mentionEditor?.dispose();
      state.mentionSource = supported ? source : null;
      state.mentionEditor = supported ? createPromptMentionEditor(state, source) : null;
    }
    if (state.mentionButton) {
      const videoGenMode = state.node.dataset.floraKind === "video-api" ? (root.CanvasApiVideoFrames?.getState?.(state.node)?.genMode || "") : "";
      const hideMention = videoGenMode && videoGenMode !== "omni";
      if (state.mentionButton.hidden !== Boolean(hideMention)) state.mentionButton.hidden = Boolean(hideMention);
    }
    if (state.mentionButton && !state.mentionButton.hidden && !state.visualPresetHost?.hidden && state.visualPresetHost.previousElementSibling !== state.mentionButton) {
      state.visualPresetHost.before(state.mentionButton);
    }
    state.mentionEditor?.sync();
    const commerce = state.node.dataset.minimaxH3Model === "h3-commerce";
    state.commerceMentionEditors ||= new Map();
    const fields = commerce ? [...state.node.querySelectorAll(".canvas-h3-commerce-prompt")] : [];
    for (const [field, editor] of state.commerceMentionEditors) {
      if (!fields.includes(field)) {
        if (state.referencePicker?.mention?.editor === editor) state.referencePicker.close();
        editor.dispose();
        state.commerceMentionEditors.delete(field);
      }
    }
    for (const field of fields) {
      if (!state.commerceMentionEditors.has(field)) {
        state.commerceMentionEditors.set(field, createPromptMentionEditor(state, field, field.dataset.promptPart));
      }
      state.commerceMentionEditors.get(field).sync();
    }
  }

  function ensureResult(state) {
    if (!["generator", "midjourney"].includes(state.node.dataset.floraKind)) {
      const media = state.resultArea?.querySelector("video[src], audio[src], .canvas-llm-output");
      const ready = media && (media.matches(".canvas-llm-output") ? Boolean(media.textContent) : Boolean(media.getAttribute("src")) && !media.closest(".canvas-media-shell")?.hidden);
      const ownTextSurface = media?.matches(".canvas-llm-output");
      if (state.placeholder && state.placeholder.hidden !== Boolean(ready || ownTextSurface)) state.placeholder.hidden = Boolean(ready || ownTextSurface);
      return;
    }
    const { node, resultArea } = state;
    let result = sourceOutsidePanel(node, ".canvas-node-result", state.panel);
    if (!result) {
      result = document.createElement("div");
      result.className = "canvas-node-result";
      result.hidden = true;
      state.createdResult = true;
    } else if (result !== state.result) {
      state.createdResult = false;
    }
    put(result, resultArea);
    state.result = result;
    if (node.dataset.resultSrc && !result.querySelector("img")) {
      const image = document.createElement("img");
      image.alt = "生成结果";
      image.src = node.dataset.resultSrc;
      result.append(image);
    }
    if (node.dataset.resultSrc && result.hidden) result.hidden = false;
    const hasImage = Boolean(result.querySelector("img") && !result.hidden);
    if (state.placeholder && state.placeholder.hidden !== hasImage) state.placeholder.hidden = hasImage;
    root.CanvasFloraNodeShell?.syncImagePreview?.(node);
  }

  function syncStatus(state) {
    const native = state.node.querySelector(":scope > .canvas-node-footer > .canvas-node-status")
      || state.nativeStatus || state.node.querySelector(".canvas-node-bar-status, .canvas-node-status, .canvas-h3-status, .canvas-audio-generator-status");
    const nativeText = native?.textContent?.trim() || "";
    const tone = native?.dataset.state || (/失败|错误|不可用|不支持|不符合|无法|不能|不足|拦截|繁忙|频繁|超时|异常|未返回|待确认|最多(?:支持|提交)|请减少|请稍后重试|请重试/.test(nativeText) ? "failed" : "idle");
    // The composer keeps no permanent status row: the run button already carries
    // the busy state, and progress or completion copy only pushed the panel
    // down. Guidance and failures keep their words so nothing is lost.
    const showText = tone === "failed" || tone === "error" || tone === "warning"
      || /^(?:请输入|请选择|请先|请连接|请上传|请检查|请重试|请重新|当前模型最多|当前.*最多支持)/.test(nativeText)
      || (state.node.classList.contains("canvas-node-image")
        && /请(?:先|连接|移除|减少|调整|在画布|重新|返回|勿重复)|^等待上游图片/.test(nativeText))
      || /不支持|不可用|不符合|已移除|已断开|已失效|无法|不能|最多/.test(nativeText);
    const mentionWarning = state.node.dataset.photoFidelity
      && state.panel.querySelector(".flora-prompt-mention-warning:not([hidden])");
    let text = showText && nativeText !== "待完成" && nativeText !== mentionWarning?.textContent ? nativeText : "";
    let resolvedTone = tone;
    if (!text && state.node.dataset.floraKind === "generator" && typeof root.getCanvasImageReferenceLimit === "function") {
      const limit = root.getCanvasImageReferenceLimit(state.node);
      const refCount = state.referencesView?.querySelectorAll?.(".flora-generator-reference-card")?.length || 0;
      if (Number.isFinite(limit) && refCount > limit) {
        text = `当前模型最多支持 ${limit} 张参考图，当前已有 ${refCount} 张，请减少后再生成。`;
        resolvedTone = "warning";
      }
    }
    const statusTextNode = state.statusText || state.status;
    if (statusTextNode.textContent !== text) statusTextNode.textContent = text;
    if (state.statusCopyButton) {
      const diagRaw = (resolvedTone === "failed" || resolvedTone === "error") && text === nativeText
        ? String(native?.dataset?.diagnostic || "")
        : "";
      state.statusCopyButton.dataset.diagnostic = diagRaw;
      state.statusCopyButton.hidden = !diagRaw;
    }
    const tooltip = text && text === nativeText ? (native?.title || text) : text;
    if (tooltip) { if (state.status.title !== tooltip) state.status.title = tooltip; }
    else if (state.status.hasAttribute("title")) state.status.removeAttribute("title");
    if (state.status.hidden !== !text) state.status.hidden = !text;
    if (state.status.dataset.state !== resolvedTone) state.status.dataset.state = resolvedTone;
    const run = state.actions.querySelector(".canvas-node-run");
    if (run) {
      const busy = String(run.getAttribute("aria-busy") === "true"
        || (run.disabled && (state.node.classList.contains("canvas-node-comfy")
          || state.node.dataset.floraKind !== "generator" && /正在|提交|生成中|处理中/.test(text))));
      if (state.panel.getAttribute("aria-busy") !== busy) state.panel.setAttribute("aria-busy", busy);
      const price = run.querySelector(".canvas-run-price")?.textContent?.trim();
      if (price !== undefined && state.price.textContent !== price) state.price.textContent = price;
      if (state.price.hidden !== !state.price.textContent) state.price.hidden = !state.price.textContent;
      const noun = ({ llm: "文本", text: "文本", "video-api": "视频", "minimax-h3": "视频", "audio-generator": "音频" })[state.node.dataset.floraKind] || "图片";
      const label = busy === "true" ? `正在生成${noun}` : `生成${noun}`;
      if (run.getAttribute("aria-label") !== label) run.setAttribute("aria-label", label);
      if (run.title !== label) run.title = label;
      const iconName = busy === "true" ? "loader-circle" : "arrow-up";
      const current = run.querySelector(".flora-generator-run-icon");
      if (current?.dataset.runIcon !== iconName) {
        current?.remove();
        const icon = document.createElement("i");
        icon.className = "flora-generator-run-icon";
        icon.dataset.lucide = iconName;
        icon.dataset.runIcon = iconName;
        icon.setAttribute("aria-hidden", "true");
        run.append(icon);
        root.lucide?.createIcons?.({ attrs: { "aria-hidden": "true", "stroke-width": 1.8 } });
      }
    }
  }

  function placePanel(state) {
    if (state.panel.hidden || !state.node.isConnected || !state.shell.isConnected) return;
    if (state.expanded) {
      root.FloraGeneratorParameters?.reposition?.(state.node);
      state.modelPicker?.reposition?.();
      state.referencePicker?.position();
      return;
    }
    bindPlaneObserver(state);
    if (!(state.shellWidth > 0) || !(state.shellHeight > 0)) {
      state.shellWidth = state.shell.offsetWidth;
      state.shellHeight = state.shell.offsetHeight;
    }
    const shellRect = projectShellRect(state.node, state.shell, state) || state.shell.getBoundingClientRect();
    const scale = shellRect.width / (state.shellWidth || shellRect.width) || 1;
    const viewportWidth = Math.max(32, root.innerWidth || document.documentElement.clientWidth);
    const viewportHeight = Math.max(32, root.innerHeight || document.documentElement.clientHeight);
    // 带生成方式分段控件的操作区（MiniMax H3）要宽一些，最下面那排参数与生成方式
    // 才能排在同一行。宽度按节点类型判定，不能等控件搬进底排后再猜；窗口确实放不下
    // 时仍回落到可用宽度，交给 CSS 换行。
    const { pickerWidth, extraWidth } = modelPickerWidthNeed(state);
    if (pickerWidth > 0) state.panel?.style.setProperty("--flora-model-picker-width", `${pickerWidth}px`);
    else state.panel?.style.removeProperty("--flora-model-picker-width");
    const width = composerPanelWidth(viewportWidth, { wide: state.node.dataset.floraKind === "minimax-h3", extraWidth });
    // 操作区属于节点：横向始终以节点为中心，绝不因为贴边而滑离节点。
    // 靠边时由 requestReveal 平移画布让位，见 canvas 的 flora-generator-reveal。
    const left = shellRect.left + shellRect.width / 2 - width / 2;
    const top = shellRect.bottom + 16;
    const maxHeight = Math.max(80, viewportHeight - top - 16);
    const properties = {
      "--flora-composer-left": `${(left - shellRect.left) / scale}px`,
      "--flora-composer-top": `${(top - shellRect.top) / scale}px`,
      "--flora-composer-width": `${width}px`,
      "--flora-composer-max-height": `${maxHeight}px`,
      "--flora-composer-counter-scale": String(1 / scale),
    };
    for (const [name, value] of Object.entries(properties)) {
      if (state.node.style.getPropertyValue(name) !== value) state.node.style.setProperty(name, value);
      // Keep the node's read-only geometry contract for host integrations,
      // but only the panel consumes these values. Inputs/chrome descendants
      // must not inherit five changing placement properties on every gesture.
      if (ownedPlacementProperties.has(name) && state.panel.style.getPropertyValue(name) !== value) state.panel.style.setProperty(name, value);
    }
    state.composerProperties = properties;
    root.FloraGeneratorParameters?.reposition?.(state.node);
    state.modelPicker?.reposition?.();
    state.referencePicker?.position();
  }

  function schedulePlace(state) {
    if (state.panel.hidden || !state.node.isConnected) return;
    if (state.placementFrame != null) return;
    state.placementFrame = root.requestAnimationFrame(() => {
      state.placementFrame = null;
      placePanel(state);
    });
  }

  function isSelected(state) {
    if (selectedIds !== null) {
      return selectedIds.length === 1 && selectedIds[0] === String(state.node.dataset.id || "");
    }
    const selected = document.querySelectorAll(".canvas-node.is-selected, .canvas-node.selected");
    return selected.length === 1 && selected[0] === state.node;
  }

  function hasDetachedShell(state) {
    return state.node.isConnected && (!state.shell.isConnected || !state.node.contains(state.shell));
  }

  function syncOne(state) {
    if (!state.panel.isConnected) return;
    syncReferenceMaterials(state);
    placeH3ModeSwitch(state);
    syncH3ModeNote(state);
    syncComfyPrompt(state);
    syncPromptMentionEditor(state);
    ensureResult(state);
    syncStatus(state);
    if (state.node.dataset.floraKind === "generator" && state.visualPresetHost) {
      if (!state.visualPresetCleanup) {
        state.visualPresetCleanup = root.FloraVisualPresets?.mount?.(state.node, state.visualPresetHost) || null;
      } else {
        root.FloraVisualPresets?.sync?.(state.node, state.visualPresetHost);
      }
    }
    const open = isSelected(state);
    if (!open && state.expanded) collapsePanel(state, false);
    if (state.panel.hidden === open) state.panel.hidden = !open;
    if (state.node.classList.contains("is-flora-composer-open") !== open) {
      state.node.classList.toggle("is-flora-composer-open", open);
    }
    if (!open) state.revealRequested = false;
    if (!open) {
      state.referencePicker?.close();
      root.FloraVisualPresets?.close?.(state.node);
      root.FloraGeneratorParameters?.close?.(state.node);
      state.modelPicker?.close?.();
    }
    if (open) schedulePlace(state);
  }

  const REFERENCE_TYPES = [
    { key: "image", label: "图片", icon: "image" },
    { key: "video", label: "视频", icon: "video" },
    { key: "audio", label: "音频", icon: "audio-lines" },
    { key: "text", label: "文本", icon: "text" },
  ];

  function referenceType(item) {
    return ["text", "llm"].includes(item?.type) ? "text" : item?.type;
  }

  function createReferencePreview(item, type, label) {
    if (type === "image" && item.url) {
      const image = document.createElement("img");
      image.loading = "lazy";
      image.decoding = "async";
      image.src = item.url;
      image.alt = label;
      image.addEventListener("error", () => image.classList.add("is-error"), { once: true });
      return image;
    }
    const icon = document.createElement("i");
    icon.dataset.lucide = type === "text" ? "text" : type === "video" ? "video" : type === "audio" ? "audio-lines" : "image";
    icon.setAttribute("aria-hidden", "true");
    return icon;
  }

  function removeReference(state, item) {
    const sourceNodeId = String(item?.sourceNodeId || "");
    if (!sourceNodeId) return;
    root.CanvasReferenceBridge?.remove?.({
      targetNodeId: state.node.dataset.id,
      sourceNodeId,
      sourcePort: item.sourcePort || "output",
    });
  }

  function createReferenceCard(state, item, type, index) {
    const label = item.workflowOnly ? "仅关联"
      : item.inputRole === "first-frame" ? "首帧"
        : `${REFERENCE_TYPES.find(entry => entry.key === type)?.label || "参考"}${index + 1}`;
    const card = document.createElement("div");
    card.className = `flora-reference-card is-${type}`;
    card.dataset.referenceType = type;
    card.dataset.referenceKey = item.key || "";
    card.dataset.workflowOnly = String(Boolean(item.workflowOnly));
    const thumb = document.createElement("button");
    thumb.type = "button";
    thumb.className = "canvas-ref-thumb flora-reference-thumb";
    if (type === "text") thumb.classList.add("flora-text-reference");
    thumb.title = type === "text"
      ? `${item.name || label}\n${String(item.text || "").slice(0, 400) || "暂无正文"}`
      : item.name || label;
    if (item.workflowOnly) thumb.title += "\n仅保留工作流关联，当前视频通道不向模型传入此图。";
    if (item.pending) thumb.title += "\n等待上游图片生成。";
    thumb.setAttribute("aria-label", `${label}：${item.name || label}`);
    thumb.draggable = false;
    thumb.setAttribute('aria-keyshortcuts', 'Alt+ArrowLeft Alt+ArrowRight');
    thumb.title += String.fromCharCode(10) + '拖动调整顺序，或按 Alt+方向键移动';
    if (type === "text" && item.sourceNodeId && state.node.dataset.floraKind === "minimax-h3"
      && state.node.dataset.minimaxH3Model !== "h3-commerce") {
      thumb.title += "\n点击定位到文字来源";
      thumb.addEventListener("click", event => {
        event.stopPropagation();
        root.CanvasReferenceBridge?.focusSource?.(item.sourceNodeId);
      });
    }
    thumb.append(createReferencePreview(item, type, label));
    const badge = document.createElement("span");
    badge.className = "flora-reference-index";
    // Text references use the section heading and tooltip for their identity;
    // leaving the tiny card itself icon-only keeps long document names out of
    // the compact material band.
    if (type === "text") badge.hidden = true;
    else badge.textContent = label;
    thumb.append(badge);
    card.append(thumb);
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "flora-reference-remove";
    remove.title = `移除${label}`;
    remove.setAttribute("aria-label", `移除${label}`);
    const closeIcon = document.createElement("i");
    closeIcon.dataset.lucide = "x";
    closeIcon.setAttribute("aria-hidden", "true");
    remove.append(closeIcon);
    remove.addEventListener("click", (event) => {
      event.stopPropagation();
      removeReference(state, item);
    });
    card.append(remove);
    return card;
  }

  function bindReferenceSorting(state) {
    const view = state.referencesView;
    let drag = null;
    let suppressClick = false;
    const clearMarks = () => view.querySelectorAll('.is-sort-dragging, .is-sort-before, .is-sort-after').forEach(card => card.classList.remove('is-sort-dragging', 'is-sort-before', 'is-sort-after'));
    const commit = (fromKey, toKey, placement, focus) => {
      root.CanvasReferenceBridge?.sort?.({targetNodeId:state.node.dataset.id, fromKey, toKey, placement});
      if (focus) [...view.querySelectorAll('.flora-reference-card')].find(card => card.dataset.referenceKey === fromKey)?.querySelector('.flora-reference-thumb')?.focus({preventScroll:true});
    };
    const cancel = () => {
      if (!drag) return;
      const pointerId = drag.id;
      suppressClick = drag.moved;
      // Suppress only the click synthesized by this pointer gesture. A
      // cancelled drag must not swallow a later remove/preview click.
      if (suppressClick) root.setTimeout(() => { suppressClick = false; }, 0);
      drag = null; clearMarks();
      if (view.hasPointerCapture?.(pointerId)) view.releasePointerCapture(pointerId);
      document.removeEventListener('keydown', escape, true);
    };
    const escape = event => {
      if (event.key === 'Escape' && drag) { event.preventDefault(); event.stopImmediatePropagation(); cancel(); }
    };
    view.addEventListener('dragstart', event => event.preventDefault());
    view.addEventListener('click', event => { if (suppressClick) { suppressClick=false; event.preventDefault(); event.stopImmediatePropagation(); } }, true);
    view.addEventListener('pointerdown', event => {
      if (event.button !== 0 || !event.target.closest('.flora-reference-thumb')) return;
      const card = event.target.closest('.flora-reference-card');
      if (card.parentElement.children.length < 2) return;
      suppressClick=false;
      drag = {id:event.pointerId, x:event.clientX, y:event.clientY, key:card.dataset.referenceKey, type:card.dataset.referenceType, moved:false};
      event.stopPropagation();
      view.setPointerCapture(event.pointerId);
      document.addEventListener('keydown', escape, true);
    });
    view.addEventListener('pointermove', event => {
      if (!drag || drag.id !== event.pointerId) return;
      if (!drag.moved && Math.hypot(event.clientX-drag.x,event.clientY-drag.y)<6) return;
      drag.moved=true; event.preventDefault(); event.stopPropagation(); clearMarks();
      const cards=[...view.querySelectorAll('.flora-reference-card')].filter(card => card.dataset.referenceType===drag.type);
      const source=cards.find(card => card.dataset.referenceKey===drag.key);
      source?.classList.add('is-sort-dragging');
      const bounds=view.getBoundingClientRect();
      if (event.clientX < bounds.left+24) view.scrollLeft-=16;
      if (event.clientX > bounds.right-24) view.scrollLeft+=16;
      drag.toKey=null;
      const hit=document.elementFromPoint(event.clientX,event.clientY)?.closest('.flora-reference-card');
      if (!hit || !view.contains(hit) || hit.dataset.referenceType!==drag.type || hit===source) return;
      const box=hit.getBoundingClientRect();
      drag.toKey=hit.dataset.referenceKey;
      drag.placement=event.clientX < box.left+box.width/2 ? 'before' : 'after';
      hit.classList.add(drag.placement==='before'?'is-sort-before':'is-sort-after');
    });
    view.addEventListener('pointerup', event => {
      if (!drag || drag.id !== event.pointerId) return;
      const current=drag; cancel();
      if (current.moved && current.toKey) commit(current.key,current.toKey,current.placement,true);
    });
    view.addEventListener('pointercancel', cancel);
    view.addEventListener('lostpointercapture', cancel);
    view.addEventListener('keydown', event => {
      if (!event.altKey || !['ArrowLeft','ArrowRight'].includes(event.key)) return;
      const card=event.target.closest('.flora-reference-card');
      if (!card || !event.target.closest('.flora-reference-thumb')) return;
      const cards=[...card.parentElement.children];
      const other=cards[cards.indexOf(card)+(event.key==='ArrowLeft'?-1:1)];
      event.preventDefault(); event.stopPropagation();
      if (other) commit(card.dataset.referenceKey,other.dataset.referenceKey,event.key==='ArrowLeft'?'before':'after',true);
    });
    state.cleanups.push(cancel);
  }

  function triggerVideoFrameUpload(state, slotKey) {
    if (!state.videoFrameInput) {
      const input = document.createElement("input");
      input.type = "file";
      input.accept = "image/*";
      input.hidden = true;
      input.className = "flora-video-frame-upload-input";
      input.addEventListener("change", (event) => {
        event.stopPropagation();
        const files = Array.from(input.files || []);
        const targetSlot = input.dataset.targetSlot || "first";
        input.value = "";
        if (files.length) {
          root.dispatchEvent(new CustomEvent("flora-generator-reference-upload", {
            detail: { node: state.node, files: files.slice(0, 1), videoFrameSlot: targetSlot },
          }));
        }
      });
      state.referenceArea.append(input);
      state.videoFrameInput = input;
    }
    state.videoFrameInput.dataset.targetSlot = slotKey === "last" ? "last" : "first";
    state.videoFrameInput.click();
  }

  function openVideoFramePicker(state, slotKey, anchorEl) {
    const picker = ensureReferencePicker(state);
    if (picker.mention) picker.close();
    picker.videoFrameSlot = slotKey === "last" ? "last" : "first";
    picker.videoFrameAnchor = anchorEl || state.addReference;
    picker.kind = "image";
    picker.title.textContent = slotKey === "last" ? "选择尾帧图片" : "选择首帧图片";
    picker.kinds.forEach((btn) => {
      btn.hidden = btn.dataset.referenceType !== "image";
      btn.classList.toggle("is-active", btn.dataset.referenceType === "image");
    });
    picker.open();
  }

  function createVideoFrameSlotElement(state, slotKey, label, item) {
    const wrap = document.createElement("div");
    wrap.className = `flora-video-frame-slot is-${slotKey}${item?.url ? " is-filled" : ""}`;
    wrap.dataset.frameSlot = slotKey;
    if (item?.url) {
      const card = document.createElement("div");
      card.className = "flora-video-frame-filled";
      const thumb = document.createElement("button");
      thumb.type = "button";
      thumb.className = "canvas-ref-thumb flora-reference-thumb flora-video-frame-thumb";
      thumb.title = `${label}：${item.name || "参考图"}\n点击更换图片`;
      thumb.setAttribute("aria-label", `更换${label}图片`);
      const img = document.createElement("img");
      img.src = item.url;
      img.alt = label;
      img.decoding = "async";
      const badge = document.createElement("span");
      badge.className = "flora-reference-index";
      badge.textContent = label;
      thumb.append(img, badge);
      thumb.addEventListener("click", (event) => {
        event.stopPropagation();
        openVideoFramePicker(state, slotKey, thumb);
      });
      const clearBtn = document.createElement("button");
      clearBtn.type = "button";
      clearBtn.className = "flora-reference-remove";
      clearBtn.title = `移除${label}`;
      clearBtn.setAttribute("aria-label", `移除${label}`);
      const xIcon = document.createElement("i");
      xIcon.dataset.lucide = "x";
      xIcon.setAttribute("aria-hidden", "true");
      clearBtn.append(xIcon);
      clearBtn.addEventListener("click", (event) => {
        event.stopPropagation();
        root.CanvasApiVideoFrames?.clearSlot?.(state.node, slotKey);
      });
      card.append(thumb, clearBtn);
      wrap.append(card);
    } else {
      const controls = document.createElement("div");
      controls.className = "flora-video-frame-empty";
      const uploadBtn = document.createElement("button");
      uploadBtn.type = "button";
      uploadBtn.className = "flora-video-frame-action is-upload";
      uploadBtn.title = `上传${label}`;
      uploadBtn.setAttribute("aria-label", `上传${label}`);
      const plusIcon = document.createElement("i");
      plusIcon.dataset.lucide = "plus";
      plusIcon.setAttribute("aria-hidden", "true");
      const text = document.createElement("span");
      text.textContent = label;
      uploadBtn.append(plusIcon, text);
      uploadBtn.addEventListener("click", (event) => {
        event.stopPropagation();
        triggerVideoFrameUpload(state, slotKey);
      });
      const pickBtn = document.createElement("button");
      pickBtn.type = "button";
      pickBtn.className = "flora-video-frame-action is-library";
      pickBtn.title = `从画布或资产库选择${label}`;
      pickBtn.setAttribute("aria-label", `从画布或资产库选择${label}`);
      const libIcon = document.createElement("i");
      libIcon.dataset.lucide = "library";
      libIcon.setAttribute("aria-hidden", "true");
      pickBtn.append(libIcon);
      pickBtn.addEventListener("click", (event) => {
        event.stopPropagation();
        openVideoFramePicker(state, slotKey, pickBtn);
      });
      controls.append(uploadBtn, pickBtn);
      wrap.append(controls);
    }
    return wrap;
  }

  function syncVideoFrameSlots(state) {
    const isVideoApi = state.node.dataset.floraKind === "video-api";
    const frameState = isVideoApi ? root.CanvasApiVideoFrames?.getState?.(state.node) : null;
    const genMode = frameState?.supportsGenModes ? frameState.genMode : "";
    const showSlots = genMode === "i2v" || genMode === "first_last";
    if (!showSlots) {
      if (state.videoFrameSlotsView) state.videoFrameSlotsView.hidden = true;
      return genMode;
    }
    if (!state.videoFrameSlotsView) {
      state.videoFrameSlotsView = document.createElement("div");
      state.videoFrameSlotsView.className = "flora-video-frame-slots";
      state.referenceArea.prepend(state.videoFrameSlotsView);
    }
    state.videoFrameSlotsView.hidden = false;
    const sig = JSON.stringify([genMode, frameState.first?.url || "", frameState.first?.name || "", frameState.last?.url || "", frameState.last?.name || ""]);
    if (state.videoFrameSlotsSignature !== sig) {
      state.videoFrameSlotsSignature = sig;
      state.videoFrameSlotsView.replaceChildren();
      state.videoFrameSlotsView.append(createVideoFrameSlotElement(state, "first", "首帧", frameState.first));
      if (genMode === "first_last") {
        const swapBtn = document.createElement("button");
        swapBtn.type = "button";
        swapBtn.className = "flora-video-frame-swap";
        swapBtn.title = "互换首尾帧";
        swapBtn.setAttribute("aria-label", "互换首尾帧");
        swapBtn.disabled = !(frameState.first?.url || frameState.last?.url);
        const swapIcon = document.createElement("i");
        swapIcon.dataset.lucide = "arrow-left-right";
        swapIcon.setAttribute("aria-hidden", "true");
        swapBtn.append(swapIcon);
        swapBtn.addEventListener("click", (event) => {
          event.stopPropagation();
          root.CanvasApiVideoFrames?.swap?.(state.node);
        });
        state.videoFrameSlotsView.append(swapBtn, createVideoFrameSlotElement(state, "last", "尾帧", frameState.last));
      }
      root.lucide?.createIcons?.({ root: state.videoFrameSlotsView, attrs: { "aria-hidden": "true", "stroke-width": 1.8 } });
    }
    return genMode;
  }

  function syncReferenceMaterials(state) {
    const refs = state.sources?.refs;
    if (refs) {
      refs.hidden = true;
      if (refs.matches?.(".canvas-node-refs")) refs.replaceChildren();
    }
    const videoGenMode = syncVideoFrameSlots(state);
    if (videoGenMode === "t2v" || videoGenMode === "i2v" || videoGenMode === "first_last") {
      if (state.referencesView) state.referencesView.hidden = true;
      if (state.addReference) state.addReference.hidden = true;
      state.referenceArea.hidden = videoGenMode === "t2v";
      return;
    }
    state.referenceArea.hidden = false;
    if (state.referencesView && state.referencesView.children.length) state.referencesView.hidden = false;
    const incoming = (root.getCanvasIncomingReferenceMaterials?.(state.node.dataset.id) || [])
      .filter(item => state.node.dataset.floraKind !== 'audio-generator' || item.type !== 'audio');
    const items = incoming.map(item => ({ ...item, referenceType: referenceType(item) }))
      .filter(item => REFERENCE_TYPES.some(entry => entry.key === item.referenceType));
    const signature = JSON.stringify(items.map(item => [item.key, item.referenceType, item.sourceNodeId, item.sourcePort, item.name, item.url, item.workflowOnly, item.inputRole, item.pending, String(item.text || "").slice(0, 400)]));
    if (!state.referencesView) {
      state.referencesView = document.createElement("div");
      state.referencesView.className = "flora-reference-materials";
      state.referenceArea.prepend(state.referencesView);
      bindReferenceSorting(state);
    }
    if (signature !== state.referenceSignature) {
      state.referenceSignature = signature;
      if (state.referencePicker?.mention && !state.referencePicker.picker.hidden) state.referencePicker.render();
      state.referencesView.replaceChildren();
      const grouped = new Map(REFERENCE_TYPES.map(type => [type.key, []]));
      items.forEach(item => grouped.get(item.referenceType).push(item));
      const activeTypes = REFERENCE_TYPES.filter(type => grouped.get(type.key).length);
      if (!activeTypes.length) {
        state.referencesView.hidden = true;
      } else {
        state.referencesView.hidden = false;
        const multi = activeTypes.length > 1;
        for (const type of activeTypes) {
          const collection = document.createElement(multi ? "section" : "div");
          collection.className = `flora-reference-collection is-${type.key}`;
          if (multi) {
            collection.setAttribute("aria-label", `${type.label}参考`);
            const heading = document.createElement("span");
            heading.className = "flora-reference-collection-title";
            heading.textContent = type.label;
            collection.append(heading);
          }
          const list = document.createElement("div");
          list.className = "flora-reference-list";
          grouped.get(type.key).forEach((item, index) => list.append(createReferenceCard(state, item, type.key, index)));
          collection.append(list);
          state.referencesView.append(collection);
        }
        root.lucide?.createIcons?.({ root: state.referencesView, attrs: { "aria-hidden": "true", "stroke-width": 1.8 } });
      }
    }
    placeReferenceAddButton(state);
    // 参考素材上限：图片生成（含 Qwen-image2.1）最多 8 张，H3 最多 9 张；
    // 到上限后收起加号入口，删掉任意一张才会重新出现。
    if (state.addReference) {
      const kind = state.node.dataset.floraKind;
      const limit = kind === "minimax-h3"
        ? 9
        : kind === "generator"
          ? (typeof root.getCanvasImageReferenceLimit === "function" ? root.getCanvasImageReferenceLimit(state.node) : 8)
          : Infinity;
      const overLimit = items.length >= limit;
      if (state.addReference.hidden !== overLimit) state.addReference.hidden = overLimit;
      state.addReference.title = overLimit
        ? `当前模型最多支持 ${limit} 张参考素材，删除多余素材后可继续添加`
        : "添加参考素材";
    }
    syncStatus(state);
  }

  // The add button sits directly behind the material cards; host captions such
  // as the first-frame file name stay after it and never push it to the far end.
  function placeReferenceAddButton(state) {
    if (!state.addReference) return;
    if (state.referencesView?.parentElement === state.referenceArea) state.referencesView.after(state.addReference);
    else state.referenceArea.append(state.addReference);
    if (state.referenceInput) state.referenceArea.append(state.referenceInput);
  }

  // 生成方式选项排在参数区之后、发送按钮之前。
  function placeH3ModeSwitch(state) {
    if (state.node.dataset.floraKind !== "minimax-h3") return;
    const modeSwitch = state.sources?.controls?.querySelector?.(".canvas-h3-mode-switch")
      || state.node.querySelector(".canvas-h3-mode-switch");
    if (!modeSwitch || modeSwitch.parentElement === state.actions) return;
    state.actions.prepend(modeSwitch);
    // 底排内容变了，宽度按节点类型重算一次位置。
    schedulePlace(state);
  }

  function h3ModeNoteText(node) {
    const mode = node.dataset.minimaxH3Mode || "reference";
    if (mode === "reference") return "";
    const refs = root.getCanvasIncomingReferenceMaterials?.(node.dataset.id) || [];
    const counts = { image: 0, video: 0, audio: 0 };
    refs.forEach((item) => { if (counts[item.type] !== undefined) counts[item.type] += 1; });
    const total = counts.image + counts.video + counts.audio;
    if (mode === "text") {
      return total ? `文生视频不使用参考素材，已连接的 ${total} 个素材会被忽略。` : "";
    }
    if (mode === "first") {
      return counts.image ? `首帧模式只使用第一张图片作为首帧，其余 ${Math.max(0, total - 1)} 个素材会被忽略。` : "首帧模式需要连接一张图片作为首帧。";
    }
    return counts.image ? `首尾帧模式使用前两张图片作为首帧和尾帧，其余 ${Math.max(0, total - Math.min(2, counts.image))} 个素材会被忽略。` : "首尾帧模式需要连接两张图片作为首帧和尾帧。";
  }

  function syncH3ModeNote(state) {
    const kind = state.node.dataset.floraKind;
    if (!["minimax-h3", "video-api"].includes(kind)) return;
    const extra = kind === "video-api" && (root.getCanvasApiVideoReferencePlan?.(state.node) || []).some(ref => ref.workflowOnly);
    const text = kind === "video-api"
      ? extra ? "当前 API 视频通道仅提交第一张图片作为首帧；标记「仅关联」的图片未传入模型。" : ""
      : h3ModeNoteText(state.node);
    if (!state.modeNote) {
      const note = document.createElement("p");
      note.className = "flora-generator-mode-note";
      state.modeNote = note;
    }
    if (state.modeNote.textContent !== text) state.modeNote.textContent = text;
    state.modeNote.hidden = !text;
    if (text && state.modeNote.parentElement !== state.promptArea) state.promptArea.prepend(state.modeNote);
    if (!text && state.modeNote.parentElement) state.modeNote.remove();
  }

  function canvasViewportBounds() {
    const viewport = document.getElementById("infiniteCanvas");
    const rect = viewport?.getBoundingClientRect?.();
    if (rect && rect.width > 0 && rect.height > 0) return { left: rect.left, right: rect.right };
    return null;
  }

  // 让位时优先贴合画布视口；视口本身比操作区还窄时退回窗口范围，保证面板整体可见。
  function revealBounds(width) {
    const windowWidth = Math.max(32, root.innerWidth || document.documentElement.clientWidth);
    const viewport = canvasViewportBounds();
    if (viewport && viewport.right - viewport.left >= width + 32) return viewport;
    return { left: 0, right: windowWidth };
  }

  function requestReveal(state) {
    if (!state || state.expanded || state.revealRequested || !state.node.isConnected) return;
    state.revealRequested = true;
    // Selecting a node only reveals its toolbar and composer. Do not pan or
    // zoom the canvas to make room: the node's position and scale must remain
    // identical before and after the click.
  }

  function syncAll() {
    for (const state of mounted.values()) {
      if (hasDetachedShell(state)
        || (state.everInPlane && (!state.node.isConnected || !state.plane?.contains(state.node)))) {
        discardDetached(state);
      } else {
        syncOne(state);
      }
    }
  }

  function onSelectionChange(event) {
    selectedIds = Array.isArray(event.detail?.selectedIds)
      ? event.detail.selectedIds.map(String)
      : [];
    syncAll();
    if (selectedIds.length === 1) {
      for (const state of mounted.values()) {
        if (String(state.node.dataset.id || "") === selectedIds[0]) requestReveal(state);
      }
    }
  }

  function onBoardChange() {
    refreshViewportOrigin();
    selectedIds = [];
    syncAll();
  }

  function onResize() {
    refreshViewportOrigin();
    syncAll();
    for (const state of mounted.values()) schedulePlace(state);
  }

  function bindGlobalListeners() {
    if (globalListenersBound) return;
    refreshViewportOrigin();
    root.addEventListener("canvas:selectionchange", onSelectionChange);
    root.addEventListener("canvas:board-changed", onBoardChange);
    root.addEventListener("resize", onResize);
    globalListenersBound = true;
  }

  function releaseGlobalListeners() {
    if (mounted.size || !globalListenersBound) return;
    root.removeEventListener("canvas:selectionchange", onSelectionChange);
    root.removeEventListener("canvas:board-changed", onBoardChange);
    root.removeEventListener("resize", onResize);
    selectedIds = null;
    globalListenersBound = false;
  }

  function observe(state) {
    const observer = new MutationObserver((records) => {
      if (mounted.get(state.node) !== state) return;
      if (hasDetachedShell(state)) {
        discardDetached(state);
        return;
      }
      const newSource = records.some((record) => record.type === "childList"
        && !state.panel.contains(record.target)
        && Array.from(record.addedNodes).some((added) => added.nodeType === 1
          && (added.matches?.(".canvas-node-refs, .canvas-node-prompt, .canvas-node-controls, .canvas-node-run, .canvas-engine-switch")
            || added.querySelector?.(".canvas-node-refs, .canvas-node-prompt, .canvas-node-controls, .canvas-node-run, .canvas-engine-switch"))));
      if (newSource) composeSources(state);
      const nativeChange = records.some(({ target, attributeName }) => {
        if (target === state.node && attributeName === "style") {
          state.referencePicker?.schedulePosition();
          // Placement writes these five variables on the node for the existing
          // CSS contract. They are not native content changes, so do not feed
          // them back into a full composer sync on every viewport frame.
          const placementOnly = state.composerProperties
            && Object.entries(state.composerProperties).every(([name, value]) => state.node.style.getPropertyValue(name) === value);
          if (!placementOnly) schedulePlace(state);
          return false;
        }
        if (state.panel.contains(target)) {
          return Boolean(target.closest?.(".canvas-node-run") || target === state.nativeStatus || state.nativeStatus?.contains(target));
        }
        return true;
      });
      if (nativeChange) syncOne(state);
    });
    observer.observe(state.node, {
      attributes: true,
      attributeFilter: ["class", "style", "hidden", "disabled", "aria-busy", "data-result-src", "data-state", "data-canvas-generation-prompt", "data-prompt-mentions", "data-comfy-prompt", "data-minimax-h3-mode"],
      childList: true,
      characterData: true,
      subtree: true,
    });
    state.cleanups.push(() => observer.disconnect());

    if (typeof root.ResizeObserver === "function") {
      const shellObserver = new root.ResizeObserver((entries) => {
        const rect = entries[0]?.contentRect;
        if (!(rect?.width > 0) || !(rect?.height > 0)) return;
        state.shellWidth = rect.width;
        state.shellHeight = rect.height;
        if (!state.panel.hidden) schedulePlace(state);
      });
      shellObserver.observe(state.shell);
      state.cleanups.push(() => shellObserver.disconnect());
    }

    // placeCanvasNode mounts the shell before appending the node to #canvasPlane.
    // The microtask sees the completed append even when the panel is hidden.
    queueMicrotask(() => {
      if (mounted.get(state.node) !== state) return;
      if (!state.node.isConnected) {
        discardDetached(state);
      } else {
        bindPlaneObserver(state);
      }
    });
  }

  function bindPlaneObserver(state) {
    const plane = state.node.closest("#canvasPlane") || document.getElementById("canvasPlane");
    if (!plane) return;
    if (state.plane === plane) {
      if (plane.contains(state.node)) state.everInPlane = true;
      return;
    }
    state.planeObserver?.disconnect();
    state.plane = plane;
    state.everInPlane = plane.contains(state.node);
    const observer = new MutationObserver((records) => {
      if (mounted.get(state.node) !== state) return;
      if (hasDetachedShell(state)) {
        discardDetached(state);
        return;
      }
      if (!state.node.isConnected || !plane.contains(state.node)) {
        if (state.everInPlane) discardDetached(state);
        return;
      }
      state.everInPlane = true;
      if (records.some((record) => record.type === "attributes" || record.addedNodes.length)) {
        schedulePlace(state);
      }
    });
    observer.observe(plane, {
      // Canvas pan/zoom updates the plane's inline transform every frame.
      // That mutation does not change node attachment or panel ownership, but
      // observing it schedules a layout read for every mounted composer.
      // Keep class changes and child-list changes for lifecycle/layout updates;
      // transform placement is driven by the canvas viewport sync itself.
      attributes: true,
      attributeFilter: ["class"],
      childList: true,
    });
    state.planeObserver = observer;
    state.cleanups.push(() => observer.disconnect());
  }

  function syncExpandButton(state) {
    const label = state.expanded ? "关闭放大操作区" : "放大操作区";
    state.expandButton.title = label;
    state.expandButton.setAttribute("aria-label", label);
    state.expandButton.setAttribute("aria-expanded", String(Boolean(state.expanded)));
    const icon = document.createElement("i");
    icon.dataset.lucide = state.expanded ? "x" : "maximize-2";
    icon.setAttribute("aria-hidden", "true");
    state.expandButton.replaceChildren(icon);
    root.lucide?.createIcons?.({ root: state.expandButton, attrs: { "aria-hidden": "true", "stroke-width": 1.8 } });
  }

  function collapsePanel(state, restoreFocus = true) {
    if (!state.expanded) return;
    state.referencePicker?.close();
    root.FloraGeneratorParameters?.close?.(state.node);
    state.modelPicker?.close?.();
    state.expanded = false;
    if (state.dialog.open) state.dialog.close();
    state.panel.classList.remove("is-expanded");
    state.shell.append(state.panel);
    syncExpandButton(state);
    schedulePlace(state);
    if (restoreFocus && state.node.isConnected && !state.panel.hidden) state.expandButton.focus({ preventScroll: true });
  }

  function expandPanel(state) {
    if (state.expanded || !state.node.isConnected) return;
    state.referencePicker?.close();
    root.FloraGeneratorParameters?.close?.(state.node);
    state.modelPicker?.close?.();
    if (!state.dialog) {
      const dialog = document.createElement("dialog");
      dialog.className = "flora-generator-expanded-dialog";
      dialog.id = `flora-generator-expanded-${state.node.dataset.id}`;
      dialog.setAttribute("aria-label", "放大生成操作区");
      state.expandButton.setAttribute("aria-controls", dialog.id);
      state.dialog = dialog;
      state.shell.append(dialog);
      dialog.addEventListener("cancel", event => { event.preventDefault(); collapsePanel(state); });
      dialog.addEventListener("close", () => { if (!dialog.open) collapsePanel(state); });
      dialog.addEventListener("click", event => {
        if (event.target !== dialog) return;
        const rect = dialog.getBoundingClientRect();
        if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) collapsePanel(state);
      });
      for (const type of ["pointerdown", "click", "dblclick", "wheel", "keydown"]) dialog.addEventListener(type, event => {
        event.stopPropagation();
        if (type === "keydown" && event.key === "Tab") {
          const focusable = Array.from(dialog.querySelectorAll('button:not(:disabled), textarea:not(:disabled), input:not(:disabled), select:not(:disabled), a[href], [contenteditable="true"], [tabindex]:not([tabindex="-1"])'))
            .filter(element => element.getClientRects().length && element.tabIndex >= 0);
          const first = focusable[0], last = focusable.at(-1);
          if (first && (!focusable.includes(document.activeElement) || event.shiftKey && document.activeElement === first || !event.shiftKey && document.activeElement === last)) {
            event.preventDefault(); (event.shiftKey ? last : first).focus();
          }
        }
        // The model menu is a child of this modal while open. Escape closes the
        // menu first, before the modal, and never reaches canvas shortcuts.
        if (type === "keydown" && event.key === "Escape" && state.modelPicker?.mount?.classList.contains("is-open")) {
          event.preventDefault(); state.modelPicker.close();
          state.modelPicker.mount.querySelector(".image-model-picker-trigger")?.focus();
        }
      });
    }
    state.expanded = true;
    state.panel.classList.add("is-expanded");
    state.dialog.append(state.panel);
    syncExpandButton(state);
    try { state.dialog.showModal(); }
    catch (error) { collapsePanel(state); throw error; }
    (state.mentionEditor?.element || state.panel.querySelector('textarea:not(:disabled):not([readonly])') || state.expandButton).focus({ preventScroll: true });
    schedulePlace(state);
  }

  function createPanel(state) {
    const panel = document.createElement("div");
    panel.className = "flora-generator-composer";
    panel.dataset.floraRegion = "generator-composer";
    panel.setAttribute("aria-label", "生成操作区");
    panel.hidden = true;
    const referenceArea = createSection("flora-generator-reference-area", "参考图");
    const promptArea = createSection("flora-generator-prompt-area", "提示词");
    const settings = createSection("flora-generator-settings", "生成参数");
    const actions = createSection("flora-generator-actions", "生成操作");
    const price = document.createElement("span");
    price.className = "flora-generator-cost";
    price.hidden = true;
    actions.append(price);
    const footer = document.createElement("div");
    footer.className = "flora-generator-footer";
    const visualPresets = document.createElement("div");
    visualPresets.className = "flora-visual-presets";
    visualPresets.hidden = state.node.dataset.floraKind !== "generator";
    settings.append(visualPresets);
    footer.append(settings, actions);
    const status = document.createElement("div");
    status.className = "flora-generator-status";
    status.setAttribute("role", "status");
    status.setAttribute("aria-live", "polite");
    status.hidden = true;
    const statusText = document.createElement("span");
    statusText.className = "flora-generator-status-text";
    const statusCopyButton = document.createElement("button");
    statusCopyButton.type = "button";
    statusCopyButton.className = "flora-generator-status-copy";
    statusCopyButton.setAttribute("aria-label", "复制报错详情");
    statusCopyButton.title = "复制报错详情";
    statusCopyButton.hidden = true;
    const copyIconSvg = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>';
    const checkIconSvg = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"></polyline></svg>';
    statusCopyButton.innerHTML = copyIconSvg;
    statusCopyButton.addEventListener("pointerdown", (event) => event.stopPropagation());
    statusCopyButton.addEventListener("click", async (event) => {
      event.stopPropagation();
      const raw = statusCopyButton.dataset.diagnostic || "";
      if (!raw) return;
      let copyPayload = raw;
      try {
        const parsed = JSON.parse(raw);
        if (typeof root.formatCanvasDiagnosticCopyText === "function") {
          copyPayload = root.formatCanvasDiagnosticCopyText(parsed);
        }
      } catch {}
      let copied = false;
      if (navigator.clipboard?.writeText) {
        try { await navigator.clipboard.writeText(copyPayload); copied = true; } catch {}
      }
      if (!copied) {
        try {
          const area = document.createElement("textarea");
          area.value = copyPayload;
          area.setAttribute("readonly", "");
          area.style.position = "fixed";
          area.style.opacity = "0";
          document.body.appendChild(area);
          area.focus();
          area.select();
          copied = document.execCommand("copy");
          area.remove();
        } catch {}
      }
      if (copied) {
        statusCopyButton.innerHTML = checkIconSvg;
        statusCopyButton.dataset.copied = "true";
        statusCopyButton.title = "已复制诊断信息";
        root.setCanvasStatus?.("已复制诊断信息");
        window.setTimeout(() => {
          statusCopyButton.innerHTML = copyIconSvg;
          delete statusCopyButton.dataset.copied;
          statusCopyButton.title = "复制报错详情";
        }, 1800);
      }
    });
    status.append(statusText, statusCopyButton);
    panel.append(referenceArea, promptArea, footer, status);
    state.shell.append(panel);
    Object.assign(state, {
      panel,
      referenceArea,
      promptArea,
      settings,
      actions,
      status,
      statusText,
      statusCopyButton,
      price,
      visualPresetHost: visualPresets,
      visualPresetCleanup: null,
    });
    const expandButton = document.createElement("button");
    expandButton.type = "button";
    expandButton.className = "flora-generator-expand";
    expandButton.setAttribute("aria-haspopup", "dialog");
    state.expandButton = expandButton;
    panel.append(expandButton);
    syncExpandButton(state);
    const toggleExpand = event => { event.stopPropagation(); if (state.expanded) collapsePanel(state); else expandPanel(state); };
    expandButton.addEventListener("click", toggleExpand);
    state.cleanups.push(() => expandButton.removeEventListener("click", toggleExpand));

    const stopPointer = (event) => event.stopPropagation();
    for (const type of ["pointerdown", "click", "dblclick", "wheel"]) {
      panel.addEventListener(type, stopPointer);
      state.cleanups.push(() => panel.removeEventListener(type, stopPointer));
    }
    addReferenceControl(state);
    if (state.node.dataset.floraKind === "audio-generator") state.addReference.hidden = true;
    state.cleanups.push(() => {
      state.mentionEditor?.dispose();
      state.commerceMentionEditors?.forEach(editor => editor.dispose());
    });
    const parametersOpen = () => state.modelPicker?.close?.();
    state.node.addEventListener("flora-generator-parameters-open", parametersOpen);
    state.cleanups.push(() => state.node.removeEventListener("flora-generator-parameters-open", parametersOpen));
    const workflowChange = () => queueMicrotask(() => {
      syncComfyPrompt(state);
      syncPromptMentionEditor(state);
    });
    state.node.addEventListener("change", workflowChange);
    state.cleanups.push(() => state.node.removeEventListener("change", workflowChange));
    const openCommerceSlotPicker = event => {
      const slot = Number(event.detail?.slot);
      if (!Number.isInteger(slot) || slot < 0 || slot > 3) return;
      const picker = ensureReferencePicker(state);
      picker.close();
      picker.commerceSlot = slot;
      picker.commerceAnchor = event.detail?.anchor;
      picker.kind = "image";
      picker.tab = "canvas";
      picker.tabs.forEach(tab => tab.setAttribute("aria-selected", String(tab.dataset.referenceTab === "canvas")));
      picker.commerceActions.hidden = false;
      picker.open();
    };
    state.node.addEventListener("flora-h3-commerce-slot-picker", openCommerceSlotPicker);
    state.cleanups.push(() => state.node.removeEventListener("flora-h3-commerce-slot-picker", openCommerceSlotPicker));
  }

  function syncComfyPrompt(state) {
    if (!state.comfyPrompt) return;
    // Qwen-image2.1 两种模式都用提示词：有参考图是图像编辑，没有参考图是文生图。
    // 占位符与 API 生图节点保持一致，操作区不留解释性文案。
    state.comfyPrompt.readOnly = false;
    state.comfyPrompt.placeholder = "输入本次生成要求，可连接文字或图片作为参考素材";
    // Restore assigns datasets after the native renderer has mounted.
    const saved = state.node.dataset.canvasGenerationPrompt ?? state.node.dataset.comfyPrompt ?? "";
    if (state.comfyPrompt.value !== saved) state.comfyPrompt.value = saved;
  }

  function composeSources(state) {
    const { node, shell, panel } = state;
    const content = shell.querySelector(":scope > .flora-node-content");
    const inputArea = content?.querySelector(":scope > .flora-node-input-area");
    const resultArea = content?.querySelector(":scope > .flora-node-result-area");
    const parameterTray = shell.querySelector(":scope > .flora-node-parameter-tray");
    state.origins = { inputArea, resultArea, parameterTray, content };
    state.resultArea = resultArea;
    // Text nodes keep their own editable surface instead of a result area, so
    // the panel must still mount when there is nothing to preview.
    if (!content && !resultArea) return;

    let refs = sourceOutsidePanel(node, ".canvas-node-refs, .canvas-llm-images, .canvas-h3-reference-grid, .canvas-audio-generator-refs", panel);
    if (!refs && node.dataset.floraKind === "video-api") {
      refs = document.createElement("div");
      refs.className = "canvas-node-refs";
      refs.hidden = true;
    }
    let prompt = sourceOutsidePanel(node, ".canvas-node-prompt, .canvas-api-video-prompt-input, .canvas-h3-prompt, .canvas-audio-generator-prompt, .canvas-midjourney-prompt-input", panel);
    const commercePrompts = sourceOutsidePanel(node, ".canvas-h3-commerce-prompts", panel);
    const commerceImages = sourceOutsidePanel(node, ".canvas-h3-commerce-images", panel);
    if (prompt) prompt.classList.add("canvas-node-prompt");
    const lyrics = node.dataset.floraKind === "audio-generator"
      ? sourceOutsidePanel(node, ".canvas-audio-generator-lyrics", panel)
      : null;
    const audioReference = node.dataset.floraKind === "audio-generator"
      ? sourceOutsidePanel(node, ".canvas-audio-generator-reference", panel) : null;
    if (node.classList.contains("canvas-node-comfy") && !state.comfyPrompt) {
      if (!prompt) {
        prompt = document.createElement("textarea");
        prompt.className = "canvas-node-prompt";
        prompt.setAttribute("aria-label", "提示词");
      }
      state.comfyPrompt = prompt;
      const savePrompt = () => root.dispatchEvent(new CustomEvent("flora-generator-prompt-change", {
        detail: { node, prompt: prompt.value },
      }));
      prompt.addEventListener("input", savePrompt);
      state.cleanups.push(() => prompt.removeEventListener("input", savePrompt));
      syncComfyPrompt(state);
    }
    const engineSwitch = sourceOutsidePanel(node, ".canvas-engine-switch", panel);
    mountEnginePicker(node);
    const controls = sourceOutsidePanel(node, ".canvas-node-controls, .canvas-llm-controls, .canvas-api-video-controls, .canvas-h3-controls, .canvas-audio-generator-controls, .canvas-midjourney-controls", panel);
    if (controls) controls.classList.add("canvas-node-controls");
    const run = sourceOutsidePanel(node, ".canvas-node-run, .canvas-h3-run, .canvas-audio-generator-run, .canvas-midjourney-run", panel);
    if (run) run.classList.add("canvas-node-run");
    const previous = state.sources || {};
    for (const [name, replacement] of Object.entries({ refs, prompt, lyrics, audioReference, engineSwitch, controls, run })) {
      if (replacement && previous[name] && previous[name] !== replacement && panel.contains(previous[name])) {
        previous[name].remove();
      }
    }
    if (engineSwitch && engineSwitch !== previous.engineSwitch) state.engineOrigin = {
      parent: engineSwitch.parentElement,
      next: engineSwitch.nextSibling,
    };
    if (run && run !== previous.run) state.runOrigin = {
      parent: run.parentElement,
      next: run.nextSibling,
    };
    state.sources = { refs, prompt, commercePrompts, commerceImages, lyrics, audioReference, engineSwitch, controls, run };
    put(refs, state.referenceArea);
    put(commerceImages, state.referenceArea);
    placeReferenceAddButton(state);
    put(prompt, state.promptArea);
    put(commercePrompts, state.promptArea);
    put(lyrics, state.promptArea);
    if (audioReference && audioReference.previousElementSibling !== state.referenceArea) state.referenceArea.after(audioReference);
    if (node.dataset.floraKind === "audio-generator" && state.promptArea) {
      state.promptArea.dataset.audioMode = node.querySelector(".canvas-audio-generator-mode")?.value || "music";
      root.CanvasAudioGenerator?.syncLayout?.(node);
    }
    if (engineSwitch && engineSwitch !== state.settings.firstElementChild) state.settings.prepend(engineSwitch);
    put(controls, state.settings);
    if (node.dataset.floraKind === "midjourney" && controls) {
      const operation = node.querySelector(".canvas-midjourney-operation-field");
      if (operation && operation.parentElement !== controls) controls.prepend(operation);
    }
    if (state.visualPresetHost && node.dataset.floraKind === "generator") {
      state.settings.append(state.visualPresetHost);
    }
    put(run, state.actions);
    placeH3ModeSwitch(state);
    if (node.classList.contains("canvas-node-comfy")) {
      for (const extra of node.querySelectorAll(".canvas-comfy-outpaint, .canvas-comfy-qwen-angle")) {
        // 扩图 / 换角度的参数面板归工具栏的工具面板所有，操作区不再收走它们。
        if (!extra.closest(".flora-generator-parameter-popover, .flora-node-tool-panel")) put(extra, controls);
      }
      // 参考行只留 API 版那样的「+」：模式（编辑/生图）由有没有参考图就能看出来，
      // 参数摘要已经在底排的「图片参数」入口上，摘要文字不再占参考行的位置。
      node.querySelector(".canvas-comfy-mode")?.setAttribute("aria-label", "选择模型");
    }
    if (["video-api", "minimax-h3"].includes(node.dataset.floraKind) && controls && !state.mediaParameters) {
      const extras = document.createElement("div");
      extras.className = "flora-media-parameters";
      for (const field of Array.from(controls.children)) {
        if (field.matches(".canvas-h3-resolution-hint")) { extras.append(field); continue; }
        if (!field.matches(".canvas-h3-field:not(.canvas-api-video-model-field)")) continue;
        // 模型是底排独立一项，不进入视频参数弹层；参考图与种子只保留取值字段。
        if (field.dataset.h3Param === "model") continue;
        extras.append(field);
      }
      if (extras.children.length) controls.append(extras);
      state.mediaParameters = extras;
    }
    if (["text", "llm"].includes(node.dataset.floraKind) && controls) {
      const presets = node.querySelector(".canvas-llm-presets");
      if (presets && !presets.closest(".flora-generator-parameter-popover")) put(presets, controls);
    }
    root.FloraGeneratorParameters?.mount?.(node, controls);
    if (node.dataset.floraKind !== "generator") {
      const nativeResult = node.querySelector(".canvas-audio-generator-result");
      if (nativeResult) put(nativeResult, resultArea);
      state.supplementary ||= [];
      for (const supplementary of node.querySelectorAll(".canvas-api-video-reference, .canvas-audio-generator-disclosure")) {
        if (!state.supplementary.includes(supplementary)) state.supplementary.push(supplementary);
        put(supplementary, state.referenceArea);
      }
      if (!state.nativeStatus) state.nativeStatus = node.querySelector(".canvas-h3-status, .canvas-audio-generator-status");
      if (state.nativeStatus && !panel.contains(state.nativeStatus)) {
        state.nativeStatus.hidden = true;
        panel.append(state.nativeStatus);
      }
    }
    const modelSelect = node.querySelector(".canvas-node-model, .canvas-api-video-model");
    if (["generator", "video-api", "text", "llm"].includes(node.dataset.floraKind) && modelSelect && !modelSelect.classList.contains("canvas-comfy-mode") && state.modelSelect !== modelSelect) {
      state.modelSelect = modelSelect;
      state.modelPicker = root.enhanceCanvasImageModelSelect?.(modelSelect);
      state.modelPicker?.setPresentation?.("flora");
      const trigger = state.modelPicker?.mount?.querySelector(".image-model-picker-trigger");
      const modelOpen = () => root.FloraGeneratorParameters?.close?.(node);
      trigger?.addEventListener("click", modelOpen);
      const modelChanged = () => { if (state.panel && !state.panel.hidden) { placePanel(state); requestReveal?.(state); } };
      modelSelect.addEventListener("change", modelChanged);
      modelSelect.addEventListener("flora-model-trigger-updated", modelChanged);
      state.cleanups.push(() => {
        trigger?.removeEventListener("click", modelOpen);
        modelSelect.removeEventListener("change", modelChanged);
        modelSelect.removeEventListener("flora-model-trigger-updated", modelChanged);
      });
    }
    let placeholder = resultArea?.querySelector(":scope > .flora-generator-placeholder") || null;
    if (resultArea && !placeholder) {
      placeholder = document.createElement("div");
      placeholder.className = "flora-generator-placeholder";
      const videoPlaceholder = ["video-api", "minimax-h3"].includes(node.dataset.floraKind);
      const imagePlaceholder = ["generator", "midjourney"].includes(node.dataset.floraKind);
      const audioPlaceholder = node.dataset.floraKind === "audio-generator";
      let icon;
      if (videoPlaceholder) {
        const svgNs = "http://www.w3.org/2000/svg";
        icon = document.createElementNS(svgNs, "svg");
        icon.classList.add("flora-video-placeholder-icon");
        icon.setAttribute("viewBox", "0 0 24 24");
        icon.setAttribute("fill", "none");
        icon.setAttribute("stroke", "currentColor");
        icon.setAttribute("stroke-width", "1.5");
        icon.setAttribute("stroke-linecap", "round");
        icon.setAttribute("stroke-linejoin", "round");
        icon.setAttribute("aria-hidden", "true");
        const rect = document.createElementNS(svgNs, "rect");
        rect.setAttribute("x", "2");
        rect.setAttribute("y", "4");
        rect.setAttribute("width", "20");
        rect.setAttribute("height", "16");
        rect.setAttribute("rx", "5");
        const play = document.createElementNS(svgNs, "path");
        play.setAttribute("d", "M9.4 8.2 Q8.5 7.7 8.5 8.8 L8.5 15.2 Q8.5 16.3 9.4 15.8 L15.6 12.4 Q16.6 12 15.6 11.6 Z");
        icon.append(rect, play);
      } else {
        icon = document.createElement("i");
        icon.dataset.lucide = ({ llm: "text", "audio-generator": "audio-lines" })[node.dataset.floraKind] || "image";
        icon.setAttribute("aria-hidden", "true");
      }
      const label = document.createElement("span");
      label.textContent = "生成结果";
      placeholder.append(icon);
      if (!videoPlaceholder && !imagePlaceholder && !audioPlaceholder && node.dataset.floraKind !== "llm") placeholder.append(label);
      resultArea.append(placeholder);
      root.lucide?.createIcons?.({ attrs: { "aria-hidden": "true", "stroke-width": 1.8 } });
    }
    state.placeholder = placeholder;
    ensureResult(state);
  }

  function dispose(state, restore) {
    collapsePanel(state, false);
    if (state.placementFrame != null) root.cancelAnimationFrame(state.placementFrame);
    state.cleanups.forEach((cleanup) => cleanup());
    state.visualPresetCleanup?.();
    state.visualPresetCleanup = null;
    root.FloraGeneratorParameters?.unmount?.(state.node);
    state.modelPicker?.close?.();
    if (restore) state.modelPicker?.setPresentation?.("canvas");
    else root.releaseCanvasImageModelPicker?.(state.modelSelect);
    if (restore) {
      const { refs, prompt, commercePrompts, commerceImages, lyrics, audioReference, engineSwitch, controls, run } = state.sources || {};
      const { inputArea, parameterTray, content } = state.origins || {};
      run?.querySelector(".flora-generator-run-icon")?.remove();
      run?.removeAttribute("aria-label");
      run?.removeAttribute("title");
      if (run) {
        const parent = state.runOrigin?.parent;
        if (parent?.isConnected && parent !== state.actions) {
          if (state.runOrigin.next?.parentElement === parent) parent.insertBefore(run, state.runOrigin.next);
          else parent.append(run);
        } else if (controls) controls.append(run);
        else put(run, content);
      }
      if (refs) refs.hidden = false;
      put(refs, inputArea || content);
      put(commerceImages, inputArea || content);
      put(lyrics, inputArea || content);
      put(audioReference, inputArea || content);
    // H3 uses a transparent textarea over a colored mirror. Move the editor
    // wrapper as one unit so the mirror stays aligned in the shared composer.
    const promptSurface = prompt.closest?.(".canvas-h3-prompt-editor") || prompt;
    put(promptSurface, inputArea || content);
      put(commercePrompts, inputArea || content);
      if (engineSwitch) {
        const parent = state.engineOrigin?.parent;
        if (parent?.isConnected && parent !== state.settings) {
          if (state.engineOrigin.next?.parentElement === parent) parent.insertBefore(engineSwitch, state.engineOrigin.next);
          else parent.append(engineSwitch);
        } else {
          put(engineSwitch, parameterTray || content);
        }
      }
      put(controls, parameterTray || content);
      for (const supplementary of state.supplementary || []) put(supplementary, inputArea || content);
      if (state.nativeStatus) { state.nativeStatus.hidden = false; put(state.nativeStatus, content); }
      if (state.createdResult && state.result?.parentElement === state.resultArea
        && !state.result.querySelector("img") && !state.node.dataset.resultSrc) {
        state.result.remove();
      }
      state.placeholder?.remove();
    }
    state.panel?.remove();
    state.dialog?.remove();
    state.node.classList.remove("is-flora-composer-open");
    for (const name of ["--flora-composer-left", "--flora-composer-top", "--flora-composer-width", "--flora-composer-max-height", "--flora-composer-counter-scale"]) {
      state.panel?.style.removeProperty(name);
      state.node.style.removeProperty(name);
    }
    state.composerProperties = null;
  }

  function discardDetached(state) {
    if (mounted.get(state.node) !== state) return;
    mounted.delete(state.node);
    dispose(state, false);
    releaseGlobalListeners();
  }

  function mount(node, shell) {
    if (!node || !shell || !COMPOSER_KINDS.has(node.dataset.floraKind)) return null;
    let state = mounted.get(node);
    if (state && state.shell !== shell) {
      dispose(state, false);
      mounted.delete(node);
      state = null;
    }
    if (!state) {
      state = { node, shell, cleanups: [], placementFrame: null };
      mounted.set(node, state);
      bindGlobalListeners();
      createPanel(state);
      composeSources(state);
      observe(state);
    } else {
      composeSources(state);
    }
    syncOne(state);
    bindPlaneObserver(state);
    if (isSelected(state)) requestReveal(state);
    return state.panel;
  }

  function sync(node) {
    const state = mounted.get(node);
    if (!state) return;
    if (hasDetachedShell(state) || (state.everInPlane && (!state.node.isConnected || !state.plane?.contains(state.node)))) discardDetached(state);
    else syncOne(state);
  }

  function syncViewport() {
    for (const state of mounted.values()) {
      if (state.panel.hidden || !state.node.isConnected) continue;
      if (state.expanded) state.referencePicker?.schedulePosition();
      else schedulePlace(state);
    }
  }

  function unmount(node) {
    const state = mounted.get(node);
    if (!state) return;
    mounted.delete(node);
    dispose(state, state.shell.isConnected && node.contains(state.shell));
    releaseGlobalListeners();
  }

  function resetForEngineSwitch(node) {
    const state = mounted.get(node);
    const modelSelect = state?.modelSelect;
    unmount(node);
    root.releaseCanvasImageModelPicker?.(modelSelect);
    unmountEnginePickers(node);
  }

  function syncNodeStatus(node) {
    const state = mounted.get(node);
    if (state) syncStatus(state);
  }

  root.FloraGeneratorComposer = Object.freeze({ mount, sync, syncStatus: syncNodeStatus, syncViewport, unmount, mountEnginePicker, unmountEnginePickers,
    resetForEngineSwitch, findPromptClipboardReferences, exportPromptClipboardText, formatPromptReferenceLabel, setPromptReferencePreview, createPromptReferenceChip,
    createAgentReferencePicker });
})(typeof window !== "undefined" ? window : globalThis);
