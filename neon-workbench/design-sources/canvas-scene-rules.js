(function initCanvasSceneRules(root, factory) {
  const geometryRules = typeof module === "object" && module.exports
    ? require("./canvas-virtualization-rules") : root.CanvasVirtualizationRules;
  const api = factory(geometryRules);
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.CanvasSceneRules = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function createCanvasSceneRules(geometryRules) {
  function finite(value, fallback = 0) {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
  }

  function normalizeBounds(input = {}) {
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

  function normalizeVisualNode(row = {}, index = 0) {
    const x = finite(row.x);
    const y = finite(row.y);
    // A saved zero means automatic DOM sizing, not a one-pixel image. Share
    // defaults with the detailed renderer when a dense viewport uses sprites.
    const fallback = geometryRules.getDefaultNodeSize(row.kind);
    const width = finite(row.width) > 0 ? finite(row.width) : fallback.width;
    const height = finite(row.height) > 0 ? finite(row.height) : fallback.height;
    return {
      id: String(row.id ?? row.external_id ?? `scene-${index}`),
      kind: String(row.kind || "image"),
      x,
      y,
      width,
      height,
      zOrder: Math.trunc(finite(row.zOrder ?? row.z_order, index)),
      previewSource: String(row.previewSource ?? row.preview_source ?? row.source ?? ""),
      title: String(row.title || "").trim().slice(0, 120),
      nodeLabelId: String(row.nodeLabelId || ""),
      _index: index,
    };
  }

  function intersects(node, bounds) {
    return node.x + node.width >= bounds.left
      && node.x <= bounds.right
      && node.y + node.height >= bounds.top
      && node.y <= bounds.bottom;
  }

  function exactGeometryKey(node) {
    // Different aspect-ratio images can share an envelope while exposing
    // different areas. Only identical image sources can occlude a duplicate.
    const imageKey = ["image", "upload"].includes(node.kind) ? node.previewSource : "";
    return `${node.x}\u0000${node.y}\u0000${node.width}\u0000${node.height}\u0000${imageKey}`;
  }

  function selectVisibleSprites(rows, options = {}) {
    const bounds = normalizeBounds(options.bounds);
    const scale = Math.max(0.000001, finite(options.scale, 1));
    const maxTexturedSprites = Math.max(0, Math.trunc(finite(options.maxTexturedSprites, 5000)));
    const candidates = (Array.isArray(rows) ? rows : [])
      .map(normalizeVisualNode)
      .filter((node) => node.id && intersects(node, bounds))
      .sort((left, right) => right.zOrder - left.zOrder || right._index - left._index);
    const retained = [];
    const exactTop = new Map();
    const occludedStacks = [];
    const subpixelTop = new Set();

    for (const node of candidates) {
      const geometryKey = exactGeometryKey(node);
      const top = exactTop.get(geometryKey);
      if (top) {
        if (!top.stack) {
          top.stack = { node: top.node, members: [] };
          occludedStacks.push(top.stack);
        }
        top.stack.members.push([node.id, node.zOrder, node.title, node.nodeLabelId]);
        continue;
      }
      exactTop.set(geometryKey, { node });
      const projectedWidth = node.width * scale;
      const projectedHeight = node.height * scale;
      if (projectedWidth < 1 && projectedHeight < 1) {
        const pixelX = Math.floor((node.x + node.width / 2 - bounds.left) * scale);
        const pixelY = Math.floor((node.y + node.height / 2 - bounds.top) * scale);
        const pixelKey = `${pixelX}:${pixelY}`;
        if (subpixelTop.has(pixelKey)) continue;
        subpixelTop.add(pixelKey);
      }
      retained.push(node);
    }

    retained.reverse();
    const centerX = (bounds.left + bounds.right) / 2;
    const centerY = (bounds.top + bounds.bottom) / 2;
    const diagonal = Math.max(1, Math.hypot(bounds.right - bounds.left, bounds.bottom - bounds.top));
    const priorityScore = (node) => {
      const visLeft = Math.max(bounds.left, node.x);
      const visTop = Math.max(bounds.top, node.y);
      const visRight = Math.min(bounds.right, node.x + node.width);
      const visBottom = Math.min(bounds.bottom, node.y + node.height);
      const visArea = Math.max(1, (visRight - visLeft) * (visBottom - visTop)) * scale * scale;
      const dist = Math.hypot((node.x + node.width / 2) - centerX, (node.y + node.height / 2) - centerY) / diagonal;
      return Math.log2(visArea + 16) / (0.25 + dist);
    };
    const texturedNodeIds = [...retained]
      .filter((node) => node.previewSource)
      .sort((left, right) => (
        priorityScore(right) - priorityScore(left)
        || right.zOrder - left.zOrder
      ))
      .slice(0, maxTexturedSprites)
      .map((node) => node.id);
    return {
      visualNodes: retained.map(({ _index, ...node }) => node),
      // Hidden copies share geometry/source, but their identities must survive
      // culling so edits can reveal the next layer before a server round trip.
      occludedStacks: occludedStacks.map(({ node: { _index, ...node }, members }) => ({ node, members })),
      texturedNodeIds,
    };
  }

  return { normalizeBounds, normalizeVisualNode, selectVisibleSprites };
});
