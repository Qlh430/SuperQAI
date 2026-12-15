"use strict";

const fs = require("node:fs");
const path = require("node:path");

const inputs = ["script-before-save-bridge.js", "canvas-script-production.js", "canvas-asset-entry.js"];

function ensureCanvasNavigationBridge(source) {
  if (source.includes("saveForNavigation: async function")) return source;
  const anchor = "window.CanvasWorkspace = {";
  if (source.split(anchor).length !== 2) throw new Error("画布导航保存桥接入口不匹配，已停止部署。");
  return source.replace(anchor, `${anchor}
  saveForNavigation: async function () {
    if (canvasState.isRestoring || canvasState.boardOpening) throw new Error("画布正在恢复，请完成后重试。");
    if (typeof isActiveCanvasBoardReadOnly === "function" && isActiveCanvasBoardReadOnly()) {
      canvasState.hasUnsavedChanges = false;
      return;
    }
    await saveCanvasBoardNow({ throwOnError: true });
    if (canvasPagedStore.getPendingOperations().length || canvasState.hasUnsavedChanges) {
      throw new Error("画布尚未保存成功，请重试后再返回。");
    }
  },`);
}

function buildCanvasScript(sourceDirectory, readSource = name => fs.readFileSync(path.join(sourceDirectory, name), "utf8")) {
  const [canvas, production, assets] = inputs.map(readSource);
  return ensureCanvasNavigationBridge(canvas) + "\n" + production + "\n" + assets;
}

module.exports = { buildCanvasScript, ensureCanvasNavigationBridge, inputs };
