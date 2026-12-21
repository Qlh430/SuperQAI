"use strict";

const fsDefault = require("node:fs");

const DEFAULT_TASK_TTL_MS = 24 * 60 * 60 * 1000;
const API_VIDEO_TASK_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_PERSIST_DELAY_MS = 400;

function normalizeTaskId(value) {
  return String(value || "");
}

function createMediaTaskService({
  filePath,
  fs = fsDefault,
  now = Date.now,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  persistDelayMs = DEFAULT_PERSIST_DELAY_MS,
  taskTtlMs = DEFAULT_TASK_TTL_MS,
  logger = console,
} = {}) {
  if (!filePath) throw new TypeError("Media task service requires a persistence file path.");
  if (!fs || typeof fs.existsSync !== "function" || typeof fs.readFileSync !== "function" || typeof fs.writeFileSync !== "function") {
    throw new TypeError("Media task service requires a filesystem adapter.");
  }

  const tasks = new Map();
  const watchers = new Map();
  let persistTimer = null;

  function get(taskId) {
    return tasks.get(normalizeTaskId(taskId));
  }

  function has(taskId) {
    return tasks.has(normalizeTaskId(taskId));
  }

  function set(taskId, task) {
    const id = normalizeTaskId(taskId);
    if (!id) throw new Error("Media task id is required.");
    const normalized = task && typeof task === "object" ? { ...task, id } : task;
    tasks.set(id, normalized);
    if (normalized?.type === "api-video") persistNow();
    return normalized;
  }

  function remove(taskId) {
    const id = normalizeTaskId(taskId);
    const removed = tasks.delete(id);
    stopWatcher(id);
    if (removed) schedulePersist();
    return removed;
  }

  function update(taskId, patch) {
    const id = normalizeTaskId(taskId);
    const task = tasks.get(id);
    if (!task) return null;
    const prevStatus = task.status;
    const updated = {
      ...task,
      ...(patch && typeof patch === "object" ? patch : {}),
      updated_at: now(),
    };
    tasks.set(id, updated);
    if (updated.type === "api-video") {
      if (updated.status !== prevStatus || updated.status === "success" || updated.status === "failed" || updated.status === "pending") {
        persistNow();
      } else {
        schedulePersist();
      }
    }
    return updated;
  }

  function listApiVideoTasks({ userId = "", boardId = "" } = {}) {
    const owner = String(userId || "").trim();
    const targetBoard = String(boardId || "").trim();
    const out = [];
    for (const task of tasks.values()) {
      if (task?.type !== "api-video") continue;
      const taskOwner = String(task.userId || task.resume?.userId || "").trim();
      if (owner && taskOwner && taskOwner !== owner) continue;
      const taskBoard = String(task.boardId || task.resume?.boardId || "").trim();
      if (targetBoard && taskBoard !== targetBoard) continue;
      out.push(task);
    }
    out.sort((a, b) => Number(a.created_at || 0) - Number(b.created_at || 0));
    return out;
  }

  function snapshotApiVideoTasks() {
    const snapshot = {};
    for (const [taskId, task] of tasks.entries()) {
      if (task?.type !== "api-video" || !task.resume?.resumeTask?.taskId) continue;
      snapshot[taskId] = {
        id: taskId,
        type: "api-video",
        status: task.status,
        progress: task.progress,
        message: task.message || "",
        error: task.error || "",
        terminalFailure: Boolean(task.terminalFailure),
        boardId: String(task.boardId || task.resume?.boardId || ""),
        nodeId: String(task.nodeId || task.resume?.nodeId || ""),
        modelId: String(task.modelId || task.resume?.modelId || ""),
        prompt: String(task.prompt || task.resume?.prompt || ""),
        created_at: task.created_at,
        updated_at: task.updated_at,
        videos: Array.isArray(task.videos) ? task.videos : [],
        images: Array.isArray(task.images) ? task.images : [],
        ...(task.last_frame_url ? { last_frame_url: task.last_frame_url } : {}),
        resume: task.resume,
      };
    }
    return snapshot;
  }

  function persistNow() {
    if (persistTimer) {
      clearTimeoutFn(persistTimer);
      persistTimer = null;
    }
    try {
      fs.writeFileSync(filePath, JSON.stringify(snapshotApiVideoTasks(), null, 2));
      return true;
    } catch {
      // Persistence failure must not stop media generation already in memory.
      return false;
    }
  }

  function schedulePersist() {
    if (persistTimer) return;
    persistTimer = setTimeoutFn(() => {
      persistTimer = null;
      persistNow();
    }, Math.max(0, Number(persistDelayMs) || 0));
    persistTimer?.unref?.();
  }

  function restoreApiVideoTasks({ onRestore } = {}) {
    let stored = {};
    try {
      if (!fs.existsSync(filePath)) return 0;
      stored = JSON.parse(fs.readFileSync(filePath, "utf8") || "{}");
    } catch {
      return 0;
    }
    if (!stored || typeof stored !== "object") return 0;

    let restored = 0;
    for (const [taskId, storedTask] of Object.entries(stored)) {
      if (!storedTask || typeof storedTask !== "object") continue;
      if (storedTask.type !== "api-video" || !storedTask.resume?.resumeTask?.taskId) continue;
      if (tasks.has(taskId)) continue;
      const finished = storedTask.status === "success";
      const confirmedFailed = storedTask.status === "failed" && storedTask.terminalFailure === true;
      const task = {
        ...storedTask,
        id: taskId,
        type: "api-video",
        boardId: String(storedTask.boardId || storedTask.resume?.boardId || ""),
        nodeId: String(storedTask.nodeId || storedTask.resume?.nodeId || ""),
        modelId: String(storedTask.modelId || storedTask.resume?.modelId || ""),
        prompt: String(storedTask.prompt || storedTask.resume?.prompt || ""),
        images: Array.isArray(storedTask.images) ? storedTask.images : [],
        videos: Array.isArray(storedTask.videos) ? storedTask.videos : [],
        status: finished ? "success" : confirmedFailed ? "failed" : "pending",
        progress: finished ? 100 : confirmedFailed ? 0 : Math.max(10, Number(storedTask.progress) || 10),
        error: confirmedFailed ? String(storedTask.error || "") : "",
        message: finished
          ? storedTask.message || "视频已生成。"
          : confirmedFailed
            ? storedTask.message || "视频生成失败。"
            : "服务重启过，正在自动查询已提交的视频任务，不会重复扣费...",
        updated_at: now(),
      };
      tasks.set(taskId, task);
      if (!finished && !confirmedFailed && typeof onRestore === "function") onRestore(taskId, task);
      restored += 1;
    }
    if (restored) logger?.log?.(`Restored ${restored} API video task(s) from ${filePath}`);
    return restored;
  }

  function setWatcher(taskId, timer) {
    const id = normalizeTaskId(taskId);
    if (!id || !timer) return;
    watchers.set(id, timer);
  }

  function hasWatcher(taskId) {
    return watchers.has(normalizeTaskId(taskId));
  }

  function deleteWatcher(taskId) {
    return watchers.delete(normalizeTaskId(taskId));
  }

  function stopWatcher(taskId) {
    const id = normalizeTaskId(taskId);
    const timer = watchers.get(id);
    if (!timer) return false;
    clearTimeoutFn(timer);
    watchers.delete(id);
    return true;
  }

  function cleanupExpired() {
    const defaultExpiresAt = now() - Math.max(0, Number(taskTtlMs) || 0);
    const videoExpiresAt = now() - Math.max(API_VIDEO_TASK_TTL_MS, Number(taskTtlMs) || 0);
    let droppedApiVideo = false;
    for (const [taskId, task] of tasks.entries()) {
      const threshold = task?.type === "api-video" ? videoExpiresAt : defaultExpiresAt;
      if ((task.updated_at || task.created_at || 0) >= threshold) continue;
      tasks.delete(taskId);
      stopWatcher(taskId);
      if (task.type === "api-video") droppedApiVideo = true;
    }
    if (droppedApiVideo) schedulePersist();
    return droppedApiVideo;
  }

  function dispose() {
    if (persistTimer) {
      clearTimeoutFn(persistTimer);
      persistTimer = null;
    }
    for (const timer of watchers.values()) clearTimeoutFn(timer);
    watchers.clear();
  }

  return Object.freeze({
    get,
    has,
    set,
    update,
    remove,
    listApiVideoTasks,
    snapshotApiVideoTasks,
    persistNow,
    schedulePersist,
    restoreApiVideoTasks,
    setWatcher,
    hasWatcher,
    deleteWatcher,
    stopWatcher,
    cleanupExpired,
    dispose,
  });
}

module.exports = { createMediaTaskService };
