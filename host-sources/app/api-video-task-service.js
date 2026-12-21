"use strict";

function createApiVideoTaskService({
  mediaTaskService,
  mediaProviderBridge,
  updateTask,
  isVideoMediaUrl,
  saveRemoteVideo,
  registerVideoOutput,
  syncVideoJobResource,
  waitForAbortableDelay,
  formatErrorMessage,
  sendJson,
  pollMs,
  taskTimeoutMs,
  watchMs,
  watchMaxMs,
  now = Date.now,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
} = {}) {
  for (const [name, dependency] of Object.entries({
    mediaTaskService,
    mediaProviderBridge,
    updateTask,
    isVideoMediaUrl,
    saveRemoteVideo,
    registerVideoOutput,
    waitForAbortableDelay,
    formatErrorMessage,
    sendJson,
  })) {
    if (!dependency) throw new TypeError(`API video task service requires ${name}.`);
  }

  const running = new Set();

  // Dreamina answers a queued clip with a queue position. Saying "排队中" is the
  // difference between an operator waiting and an operator resubmitting a paid job.
  function queueMessage(progress) {
    if (!progress || typeof progress !== "object") return "";
    const position = Number(progress.position);
    if (!Number.isFinite(position) || position <= 0) return "";
    const length = Number(progress.length);
    return Number.isFinite(length) && length > 0
      ? `即梦排队中：前面还有 ${Math.round(position)} 位（共 ${Math.round(length)} 位）`
      : `即梦排队中：前面还有 ${Math.round(position)} 位`;
  }

  function isTerminalTaskFailure(error) {
    const code = String(error?.code || "");
    return ["UPSTREAM_TASK_FAILED", "jimeng_cli_task_failed"].includes(code);
  }

  function syncJob(task) {
    if (task && typeof syncVideoJobResource === "function") {
      Promise.resolve(syncVideoJobResource(task)).catch(() => {});
    }
  }

  function handlePollFailure(taskId, error) {
    const message = formatErrorMessage(error);
    if (isTerminalTaskFailure(error)) {
      const updated = updateTask(taskId, {
        status: "failed",
        terminalFailure: true,
        progress: 0,
        message: `视频生成失败：${message}`,
        error: message,
      });
      syncJob(updated);
      return;
    }
    const existing = mediaTaskService.get(taskId);
    const updated = updateTask(taskId, {
      status: "pending",
      terminalFailure: false,
      progress: Math.max(10, Number(existing?.progress) || 10),
      message: `任务已提交，查询时遇到异常（${message}）；后台将继续自动跟进，也可点击继续查询，不会重复扣费。`,
      error: message,
    });
    syncJob(updated);
    scheduleWatch(taskId);
  }

  // A query that failed while the task kept its upstream id is a slow task, not a
  // lost one: the same task is polled again instead of reporting a failure.
  // Terminal upstream failures (e.g. content moderation rejection) must NEVER be
  // swallowed as pending even if submissionState is "submitted".
  function isPendingError(error) {
    if (isTerminalTaskFailure(error) || error?.terminalFailure === true) return false;
    const code = String(error?.code || "");
    if (["UPSTREAM_TASK_PENDING", "UPSTREAM_TIMEOUT", "jimeng_cli_query_failed"].includes(code)) return true;
    if (["submitted", "unknown"].includes(String(error?.submissionState || ""))) return true;
    return error?.retryable === true;
  }

  async function runTask(taskId, context, options = {}) {
    const startedAt = now();
    const timeoutMs = Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
      ? Number(options.timeoutMs)
      : taskTimeoutMs;
    const deadline = startedAt + timeoutMs;
    // 排队时长要按任务本身算，不然后台每次补查都会显示"已等待 3 秒"。
    const taskStartedAt = Number(mediaTaskService.get(taskId)?.created_at) || startedAt;
    let attempt = 0;
    let pendingMessage = "";
    while (now() < deadline) {
      if (attempt > 0) await waitForAbortableDelay(pollMs);
      attempt += 1;
      let result;
      try {
        result = await mediaProviderBridge.generateVideo({
          prompt: context.prompt,
          providerId: context.providerId,
          modelId: context.modelId,
          options: { resumeTask: context.resumeTask },
        });
      } catch (error) {
        if (!isPendingError(error)) throw error;
        pendingMessage = pendingMessage || "视频仍在排队或生成中，任务已保留；稍后可继续查询。";
        updateTask(taskId, {
          progress: Math.min(90, 12 + attempt * 4),
          message: pendingMessage,
        });
        continue;
      }
      const data = Array.isArray(result?.data) ? result.data : [];
      const seenUrls = new Set();
      const remoteItems = data.filter((item) => {
        const url = String(item?.url || "").trim();
        if (!url || seenUrls.has(url)) return false;
        const accepted = isVideoMediaUrl(url)
          || (/^https?:\/\//i.test(url) && (/\/content(?:$|\?)/i.test(url) || !/\.(?:png|jpe?g|webp|gif|bmp|svg|html|json)(?:$|\?)/i.test(url)));
        if (!accepted) return false;
        seenUrls.add(url);
        return true;
      });
      if (!remoteItems.length) {
        const waited = Math.round((now() - taskStartedAt) / 1000);
        const queued = queueMessage(result?.progress);
        const upstreamPercent = Number(result?.progress?.percent);
        const progressValue = Number.isFinite(upstreamPercent) && upstreamPercent > 0
          ? Math.max(8, Math.min(92, Math.round(upstreamPercent)))
          : Math.min(90, 12 + attempt * 4);
        const statusWord = String(result?.progress?.status || "").toLowerCase();
        if (queued) pendingMessage = queued;
        updateTask(taskId, {
          progress: progressValue,
          message: queued || (statusWord === "queued" || statusWord === "pending"
            ? `视频排队中，已等待 ${waited} 秒...`
            : `视频正在生成，已等待 ${waited} 秒...`),
        });
        continue;
      }
      updateTask(taskId, { progress: 94, message: "视频生成完成，正在保存到本地..." });
      const videos = [];
      for (const [index, item] of remoteItems.slice(0, 4).entries()) {
        const saved = await saveRemoteVideo(String(item.url), `api_video_${Date.now()}_`, {
          ownerUserId: context.userId,
          taskId,
          index,
          ...(item.headers ? { headers: item.headers } : {}),
        });
        if (saved && !videos.includes(saved)) videos.push(saved);
      }
      if (!videos.length) throw new Error("视频已生成，但没有可用的本地文件。");
      for (const url of videos) {
        await registerVideoOutput(context.userId, url, {
          prompt: context.prompt || "",
          model: context.modelId || "",
          boardId: context.boardId || "",
          nodeId: context.nodeId || "",
          sourceTaskId: taskId,
        });
      }
      const lastFrameUrl = String(result?.lastFrameUrl || remoteItems[0]?.last_frame_url || "").trim();
      const finished = updateTask(taskId, {
        status: "success",
        terminalFailure: false,
        progress: 100,
        error: "",
        message: "视频生成完成。",
        videos,
        ...(lastFrameUrl ? { last_frame_url: lastFrameUrl } : {}),
      });
      syncJob(finished);
      return;
    }
    // The wait budget ran out while the upstream task still exists. Reporting a
    // failure here would invite a second paid submission for a clip that is merely
    // queued or still rendering.
    const pendingTask = updateTask(taskId, {
      status: "pending",
      terminalFailure: false,
      progress: 90,
      error: "",
      message: pendingMessage || "视频仍在排队或生成中，任务已保留；稍后可继续查询。",
    });
    syncJob(pendingTask);
    scheduleWatch(taskId);
  }

  // Polling is restartable: the first submission and every later "继续查询" go
  // through the same loop, so a queued clip is never re-submitted.
  function startPolling(taskId, message) {
    const task = mediaTaskService.get(taskId);
    const context = task?.resume;
    if (!context?.resumeTask?.taskId) throw new Error("这个视频任务没有可继续查询的上游任务编号。");
    if (running.has(taskId)) return false;
    running.add(taskId);
    // 手动"继续查询"和后台跟进不能同时跑同一笔任务。
    stopWatch(taskId);
    const runningTask = updateTask(taskId, {
      status: "running",
      terminalFailure: false,
      progress: Math.max(8, Number(task.progress) || 0),
      error: "",
      message: message || "正在查询已提交的视频任务...",
    });
    syncJob(runningTask);
    runTask(taskId, context)
      .catch((error) => {
        handlePollFailure(taskId, error);
      })
      .finally(() => { running.delete(taskId); });
    return true;
  }

  function stopWatch(taskId) {
    return mediaTaskService.stopWatcher(taskId);
  }

  /**
   * 排队中的视频任务在快速轮询窗口结束后由这里接手：隔几分钟探一次，直到出片、
   * 真正失败、记录消失或超过跟进时限。这样即使要等十几小时，结果也会自己落回
   * 画布，而不是等用户想起再点一次。
   */
  function scheduleWatch(taskId, delayMs = watchMs) {
    const id = String(taskId || "");
    if (!id || mediaTaskService.hasWatcher(id)) return false;
    const task = mediaTaskService.get(id);
    if (!task || task.type !== "api-video" || !task.resume?.resumeTask?.taskId) return false;
    if (task.status === "success" || task.status === "failed") return false;
    if (now() - (task.created_at || now()) > watchMaxMs) return false;
    const timer = setTimeoutFn(() => {
      mediaTaskService.deleteWatcher(id);
      const current = mediaTaskService.get(id);
      if (!current || current.status === "success" || current.status === "failed") return;
      if (now() - (current.created_at || now()) > watchMaxMs) return;
      if (running.has(id)) {
        scheduleWatch(id);
        return;
      }
      running.add(id);
      // 一次补查只探很短一段，避免后台长期占着轮询循环。
      runTask(id, current.resume, { timeoutMs: pollMs })
        .catch((error) => {
          handlePollFailure(id, error);
        })
        .finally(() => {
          running.delete(id);
          const latest = mediaTaskService.get(id);
          if (latest && latest.status !== "success" && !(latest.status === "failed" && latest.terminalFailure === true)) {
            scheduleWatch(id);
          }
        });
    }, Math.max(1_000, Number(delayMs) || watchMs));
    timer.unref?.();
    mediaTaskService.setWatcher(id, timer);
    return true;
  }

  async function handleResume(req, res, taskId) {
    try {
      const task = mediaTaskService.get(taskId);
      if (!task || task.type !== "api-video") {
        sendJson(res, 404, { error: "没有找到这个视频任务。", code: "VIDEO_TASK_NOT_FOUND" });
        return;
      }
      if (task.status === "success") {
        sendJson(res, 200, { task_id: task.id, status: task.status, videos: task.videos || [] });
        return;
      }
      startPolling(task.id, "正在继续查询已提交的视频任务...");
      sendJson(res, 202, { task_id: task.id, status: "running" });
    } catch (error) {
      sendJson(res, 400, { error: formatErrorMessage(error), code: String(error?.code || "") });
    }
  }

  function handleListTasks(req, res) {
    try {
      const userId = String(req?.auth?.user?.id || "").trim();
      let boardId = "";
      try {
        const parsed = new URL(req?.url || "/", `http://${req?.headers?.host || "localhost"}`);
        boardId = String(parsed.searchParams.get("boardId") || parsed.searchParams.get("board_id") || "").trim();
      } catch {}
      const list = typeof mediaTaskService.listApiVideoTasks === "function"
        ? mediaTaskService.listApiVideoTasks({ userId, boardId })
        : [];
      const tasks = list.map((task) => ({
        id: task.id,
        status: task.status,
        progress: Number(task.progress) || 0,
        message: String(task.message || ""),
        error: String(task.error || ""),
        terminalFailure: Boolean(task.terminalFailure),
        videos: Array.isArray(task.videos) ? task.videos : [],
        ...(task.last_frame_url ? { last_frame_url: task.last_frame_url } : {}),
        boardId: String(task.boardId || task.resume?.boardId || ""),
        nodeId: String(task.nodeId || task.resume?.nodeId || ""),
        modelId: String(task.modelId || task.resume?.modelId || ""),
        prompt: String(task.prompt || task.resume?.prompt || ""),
        created_at: Number(task.created_at) || 0,
        updated_at: Number(task.updated_at) || 0,
      }));
      sendJson(res, 200, { tasks });
    } catch (error) {
      sendJson(res, 400, { error: formatErrorMessage(error) });
    }
  }

  return Object.freeze({
    runTask,
    startPolling,
    stopWatch,
    scheduleWatch,
    handleResume,
    handleListTasks,
    isRunning: (taskId) => running.has(String(taskId || "")),
  });
}

module.exports = { createApiVideoTaskService };
