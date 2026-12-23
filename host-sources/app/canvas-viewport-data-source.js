(function initCanvasViewportDataSource(root, factory) {
  const contract = typeof module === "object" && module.exports
    ? require("./canvas-engine-contract")
    : root?.CanvasEngineContract;
  const api = factory(contract);
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.CanvasViewportDataSource = api.CanvasViewportDataSource;
})(typeof globalThis !== "undefined" ? globalThis : this, function createViewportDataSource(engineContract) {
  function finite(value, fallback = 0) {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
  }

  function normalizeRect(input = {}) {
    const left = finite(input.left);
    const top = finite(input.top);
    const right = finite(input.right, left);
    const bottom = finite(input.bottom, top);
    return {
      left: Math.min(left, right),
      top: Math.min(top, bottom),
      right: Math.max(left, right),
      bottom: Math.max(top, bottom),
    };
  }

  function expandRect(input, factor) {
    const rect = normalizeRect(input);
    const width = Math.max(1, rect.right - rect.left);
    const height = Math.max(1, rect.bottom - rect.top);
    const safeFactor = Math.max(1, finite(factor, 1));
    const horizontal = width * (safeFactor - 1) / 2;
    const vertical = height * (safeFactor - 1) / 2;
    return {
      left: rect.left - horizontal,
      top: rect.top - vertical,
      right: rect.right + horizontal,
      bottom: rect.bottom + vertical,
    };
  }

  function containsRect(outer, inner) {
    return outer.left <= inner.left
      && outer.top <= inner.top
      && outer.right >= inner.right
      && outer.bottom >= inner.bottom;
  }

  function compatibleScale(previous, current) {
    return current < previous * 2 && previous < current * 2;
  }

  class CanvasViewportDataSource {
    constructor({
      fetchImpl,
      store,
      endpointBase = "/api/canvas/boards",
      getBoardId,
      overscanFactor = 1.5,
      onStatus = () => {},
      expectedEngineVersion = engineContract?.ENGINE_VERSION,
    } = {}) {
      if (typeof fetchImpl !== "function" || !store || typeof getBoardId !== "function") {
        throw new Error("CanvasViewportDataSource requires fetch, store, and board adapters.");
      }
      this.fetchImpl = fetchImpl;
      this.store = store;
      this.endpointBase = String(endpointBase || "/api/canvas/boards").replace(/\/+$/, "");
      this.getBoardId = getBoardId;
      this.overscanFactor = Math.max(1, finite(overscanFactor, 1.5));
      this.onStatus = typeof onStatus === "function" ? onStatus : () => {};
      this.expectedEngineVersion = String(expectedEngineVersion || "");
      this.generation = 0;
      this.active = null;
      this.pending = null;
      this.metrics = { requests: 0, reused: 0, aborted: 0, installed: 0 };
      this.lastFulfilled = null;
      this.disposed = false;
    }

    buildUrl(boardId, viewport, rect, generation) {
      const url = new URL(
        `${this.endpointBase}/${encodeURIComponent(boardId)}/viewport`,
        typeof location === "object" && location?.origin ? location.origin : "http://localhost",
      );
      for (const [key, value] of Object.entries({
        ...rect,
        scale: Math.max(0.01, finite(viewport.scale, 1)),
        nodeLimit: 800,
        connectionLimit: 1200,
        generation,
      })) url.searchParams.set(key, String(value));
      if (url.origin === "http://localhost" && !/^https?:/i.test(this.endpointBase)) {
        return `${url.pathname}${url.search}`;
      }
      return url.toString();
    }

    canReuse(boardId, rect, scale) {
      const fulfilled = this.lastFulfilled;
      if (!fulfilled || fulfilled.boardId !== boardId) return false;
      if (!containsRect(fulfilled.rect, rect)) return false;
      if (!compatibleScale(fulfilled.scale, scale)) return false;
      // Do not keep a low-zoom scene page after crossing into the >= 30% interactive zoom band.
      if (fulfilled.mode === "scene" && fulfilled.scale < 0.3 && scale >= 0.3) return false;
      if (Number(this.store.boardRevision) !== Number(fulfilled.boardRevision)) return false;
      const residentMode = this.store.scenePage
        ? "scene"
        : this.store.lodPage
          ? "lod"
          : "detail";
      return fulfilled.mode === residentMode;
    }

    request(viewport = {}, options = {}) {
      if (this.disposed) return Promise.resolve({ ignored: true, disposed: true });
      const boardId = String(this.getBoardId() || "").trim();
      if (!boardId) {
        const error = new Error("Canvas viewport request requires an active board.");
        error.code = "canvas_board_missing";
        this.onStatus({ state: "error", generation: String(this.generation), error });
        return Promise.reject(error);
      }
      const factor = options.prefetch ? this.overscanFactor * 1.5 : this.overscanFactor;
      const rect = expandRect(viewport, factor);
      const scale = Math.max(0.01, finite(viewport.scale, 1));
      if (this.active && this.active.boardId !== boardId) this.cancel();
      const active = this.active;
      if (active && active.boardRevision === this.store.boardRevision && containsRect(active.rect, rect)
        && compatibleScale(active.scale, scale) && !(active.scale < 0.3 && scale >= 0.3)) {
        this.metrics.reused += 1;
        active.superseded = false;
        this.pending?.resolve(active.promise);
        this.pending = null;
        return active.promise;
      }
      if (this.canReuse(boardId, rect, scale)) {
        const skipped = { skipped: true, generation: String(this.generation) };
        this.pending?.resolve(skipped);
        this.pending = null;
        if (active) active.superseded = true;
        return Promise.resolve(skipped);
      }
      if (!active) return this.start(boardId, viewport, rect);
      if (this.pending) {
        this.pending.viewport = viewport;
        this.pending.rect = rect;
      } else {
        let resolve;
        let reject;
        const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
        this.pending = { boardId, viewport, rect, promise, resolve, reject };
      }
      return this.pending.promise;
    }

    start(boardId, viewport, rect) {
      const generation = String(++this.generation);
      const controller = new AbortController();
      const active = { boardId, rect, generation, controller, scale: Math.max(0.01, finite(viewport.scale, 1)),
        boardRevision: this.store.boardRevision, superseded: false };
      this.active = active;
      active.promise = this.load(active, viewport).finally(() => {
        if (this.active !== active) return;
        this.active = null;
        const pending = this.pending;
        this.pending = null;
        if (!pending) return;
        if (String(this.getBoardId() || "").trim() !== pending.boardId || this.disposed) pending.resolve({ ignored: true });
        else this.start(pending.boardId, pending.viewport, pending.rect).then(pending.resolve, pending.reject);
      });
      return active.promise;
    }

    async load(active, viewport) {
      const { boardId, rect, generation, controller } = active;
      const obsolete = () => this.active !== active || controller.signal.aborted || this.disposed
        || String(this.getBoardId() || "").trim() !== boardId || this.pending !== null || active.superseded;
      this.metrics.requests += 1;
      this.onStatus({ state: "loading", generation, error: null });
      const url = this.buildUrl(boardId, viewport, rect, generation);
      try {
        const response = await this.fetchImpl(url, {
          signal: controller.signal,
          headers: { Accept: "application/json" },
        });
        if (!response?.ok) {
          throw new Error(`Canvas viewport request failed: ${Number(response?.status || 0)}`);
        }
        if (obsolete()) {
          if (this.active === active && !this.pending) this.onStatus({ state: "idle", generation, error: null });
          await response.body?.cancel().catch(() => {});
          return { ignored: true, generation };
        }
        const page = await response.json();
        if (obsolete()) {
          if (this.active === active && !this.pending) this.onStatus({ state: "idle", generation, error: null });
          return { ignored: true, generation };
        }
        if (page?.state === "migrating") {
          this.onStatus({ state: "migrating", generation, error: null, progress: page.progress });
          return { ...page, generation };
        }
        if (this.expectedEngineVersion) {
          engineContract.assertCompatible(page?.engineVersion, this.expectedEngineVersion);
        }
        const nextPage = { ...page, generation, bounds: rect, viewportScale: active.scale };
        if (this.store.applyViewportPage(nextPage) === false) {
          this.onStatus({ state: "idle", generation, error: null });
          return { ignored: true, stale: true, generation };
        }
        this.metrics.installed += 1;
        this.lastFulfilled = page.truncated ? null : {
          boardId,
          rect,
          scale: active.scale,
          boardRevision: Number(page.boardRevision || 0),
          mode: String(page.mode || "detail"),
        };
        this.onStatus({ state: "ready", generation, error: null });
        return nextPage;
      } catch (error) {
        if (obsolete()) {
          if (this.active === active && !this.pending) this.onStatus({ state: "idle", generation, error: null });
          return { ignored: true, aborted: controller.signal.aborted, generation };
        }
        this.onStatus({ state: "error", generation, error });
        throw error;
      }
    }

    prefetch(viewport) {
      return this.request(viewport, { prefetch: true });
    }

    cancel() {
      this.generation += 1;
      const active = this.active;
      this.active = null;
      this.pending?.resolve({ ignored: true, aborted: true });
      this.pending = null;
      this.lastFulfilled = null;
      if (!active) return;
      this.metrics.aborted += 1;
      active.controller.abort();
      this.onStatus({ state: "aborted", generation: active.generation, error: null });
    }

    dispose() {
      if (this.disposed) return;
      this.cancel();
      this.disposed = true;
      this.lastFulfilled = null;
    }
  }

  return { CanvasViewportDataSource, normalizeRect, expandRect };
});
