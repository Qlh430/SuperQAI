(function initImageLoadingRules(root, factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.ImageLoadingRules = api;
})(typeof globalThis !== "undefined" ? globalThis : this, () => {
  const DETAIL_SCALE = 2;
  const DETAIL_IDLE_MS = 300;
  const THUMBNAIL_MAX_SIDE = 640;
  const ORIGINAL_UPGRADE_DEVICE_PX = Math.round(THUMBNAIL_MAX_SIDE * 1.1);
  const ORIGINAL_DOWNGRADE_DEVICE_PX = Math.round(THUMBNAIL_MAX_SIDE * 0.85);
  const THUMBNAIL_QUALITY = 0.76;

  function getCanvasVisibleRect(viewport, transform, margin = 240) {
    const scale = Math.max(0.01, Number(transform?.scale) || 1);
    const left = (-Number(transform?.x || 0)) / scale;
    const top = (-Number(transform?.y || 0)) / scale;
    const pad = Math.max(0, Number(margin) || 0) / scale;
    return {
      left: left - pad,
      top: top - pad,
      right: left + Math.max(0, Number(viewport?.width) || 0) / scale + pad,
      bottom: top + Math.max(0, Number(viewport?.height) || 0) / scale + pad,
    };
  }

  function rectsIntersect(a, b) {
    return Boolean(
      a
      && b
      && Number(a.left) < Number(b.right)
      && Number(a.right) > Number(b.left)
      && Number(a.top) < Number(b.bottom)
      && Number(a.bottom) > Number(b.top),
    );
  }

  function chooseCanvasImageQuality({ visible, detailReady, currentQuality, displayedMaxSide }) {
    if (!visible) return "unloaded";
    if (!["thumbnail", "original"].includes(currentQuality)) return "thumbnail";
    const displayedDevicePixels = Math.floor(Number(displayedMaxSide));
    if (!Number.isFinite(displayedDevicePixels) || displayedDevicePixels <= 0) return "thumbnail";
    if (currentQuality === "original") {
      return displayedDevicePixels >= ORIGINAL_DOWNGRADE_DEVICE_PX ? "original" : "thumbnail";
    }
    if (displayedDevicePixels <= ORIGINAL_UPGRADE_DEVICE_PX) return "thumbnail";
    return Boolean(detailReady) ? "original" : "thumbnail";
  }

  function shouldGenerateThumbnail({ width, height, bytes }) {
    return Math.max(Number(width) || 0, Number(height) || 0) > THUMBNAIL_MAX_SIDE
      || Number(bytes) > 1024 * 1024;
  }

  return {
    DETAIL_SCALE,
    DETAIL_IDLE_MS,
    THUMBNAIL_MAX_SIDE,
    ORIGINAL_UPGRADE_DEVICE_PX,
    ORIGINAL_DOWNGRADE_DEVICE_PX,
    THUMBNAIL_QUALITY,
    getCanvasVisibleRect,
    rectsIntersect,
    chooseCanvasImageQuality,
    shouldGenerateThumbnail,
  };
});
