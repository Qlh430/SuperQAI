"use strict";

(() => {
  const MINIMUM_PRECHECK_BYTES = 1024 * 1024;
  const workerUrl = "/media-hash-worker.js";

  function hashFile(file, { signal, onProgress } = {}) {
    if (!(file instanceof Blob)) return Promise.reject(new TypeError("请选择可读取的媒体文件。"));
    if (signal?.aborted) return Promise.reject(signal.reason || new DOMException("已取消", "AbortError"));

    return new Promise((resolve, reject) => {
      const id = crypto.getRandomValues(new Uint32Array(1))[0];
      let worker;
      try {
        worker = new Worker(workerUrl, { name: "media-sha256" });
      } catch {
        reject(new Error("媒体摘要计算组件不可用，请刷新工作台后重试。"));
        return;
      }
      const cleanup = () => {
        signal?.removeEventListener("abort", abort);
        worker.terminate();
      };
      const abort = () => {
        cleanup();
        reject(signal.reason || new DOMException("已取消", "AbortError"));
      };
      signal?.addEventListener("abort", abort, { once: true });
      worker.onmessage = event => {
        if (event.data?.id !== id) return;
        if (event.data.type === "progress") {
          onProgress?.({ phase: "hash", completed: event.data.completed, total: event.data.total });
          return;
        }
        cleanup();
        if (event.data.type === "complete") resolve({ sha256: event.data.sha256, bytes: event.data.bytes });
        else reject(new Error(event.data.error || "媒体摘要计算失败。"));
      };
      worker.onerror = () => {
        cleanup();
        reject(new Error("媒体摘要计算失败，请重新选择文件。"));
      };
      try { worker.postMessage({ id, file }); }
      catch (error) { cleanup(); reject(error); }
    });
  }

  async function preflight(file, {
    signal,
    context = {},
    onProgress,
    minimumBytes = MINIMUM_PRECHECK_BYTES,
    fetchImpl = fetch,
    digest,
  } = {}) {
    signal?.throwIfAborted();
    if (!(file instanceof Blob)) throw new TypeError("请选择可读取的媒体文件。");
    if (!Number.isSafeInteger(file.size) || file.size <= 0) throw new Error("媒体文件为空或大小无效。");
    if (file.size < minimumBytes) return { match: false, skipped: "small-file" };

    const startedAt = performance.now();
    const { sha256, bytes } = digest || await hashFile(file, { signal, onProgress });
    onProgress?.({ phase: "checking", elapsedMs: performance.now() - startedAt });
    const response = await fetchImpl("/api/assets/import/reuse", {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sha256,
        bytes,
        projectId: context.projectId || "",
        boardId: context.projectId && context.boardId || "",
        kind: file.type.split("/")[0],
      }),
      signal,
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `媒体预检失败（${response.status}）。`);
    return {
      ...data,
      sha256,
      bytes,
      elapsedMs: performance.now() - startedAt,
    };
  }

  function uploadBinary(url, file, { signal, headers = {}, onProgress } = {}) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason || new DOMException("已取消", "AbortError"));
        return;
      }
      const request = new XMLHttpRequest();
      const cleanup = () => signal?.removeEventListener("abort", abort);
      const abort = () => request.abort();
      request.open("POST", url);
      request.withCredentials = true;
      if (window.BenDoAccountId) request.setRequestHeader("X-BenDo-Account", window.BenDoAccountId);
      for (const [name, value] of Object.entries(headers)) request.setRequestHeader(name, value);
      request.upload.onprogress = event => {
        onProgress?.({
          phase: "upload",
          completed: event.loaded,
          total: event.lengthComputable ? event.total : file.size,
        });
      };
      request.onload = () => {
        cleanup();
        let data;
        try { data = JSON.parse(request.responseText || "{}"); }
        catch { reject(new Error("上传服务返回了无法识别的内容。")); return; }
        if (request.status < 200 || request.status >= 300) {
          reject(new Error(data.error || data.message || `媒体上传失败（${request.status}）。`));
          return;
        }
        resolve(data);
      };
      request.onerror = () => {
        cleanup();
        reject(new Error("无法连接上传服务，请检查网络后重试。"));
      };
      request.onabort = () => {
        cleanup();
        reject(signal?.reason || new DOMException("已取消", "AbortError"));
      };
      signal?.addEventListener("abort", abort, { once: true });
      request.send(file);
    });
  }

  async function upload(file, options = {}) {
    const { signal, onProgress, context = {}, target = "media", source, digest } = options;
    if (source !== "generated") {
      const hit = await preflight(file, { signal, onProgress, context, digest });
      if (hit.match) return hit;
    }
    const image = target === "image";
    const url = image ? "/api/upload-image" : "/api/upload-media";
    const headers = { "X-File-Name": encodeURIComponent(file.name || "media") };
    if (source === "generated") headers["X-Media-Source"] = source;
    const type = file.type || (image ? "image/png" : "application/octet-stream");
    onProgress?.({ phase: "upload", completed: 0, total: file.size });
    let result;
    if (file.size <= 6 * 1024 * 1024) {
      result = await uploadBinary(target === "asset" ? "/api/assets/import" : url, file, {
        signal, headers: { ...headers, "Content-Type": type }, onProgress,
      });
    } else {
      const chunkSize = 4 * 1024 * 1024;
      const total = Math.ceil(file.size / chunkSize);
      const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join("");
      for (let index = 0; index < total; index++) {
        const offset = index * chunkSize;
        result = await uploadBinary(url + "/chunk", file.slice(offset, offset + chunkSize), {
          signal,
          headers: { ...headers, "Content-Type": "application/octet-stream", "X-Upload-Id": id,
            "X-Chunk-Index": String(index), "X-Chunk-Total": String(total), "X-File-Type": type },
          onProgress: event => onProgress?.({ phase: "upload", completed: offset + event.completed, total: file.size }),
        });
      }
      if (!result?.complete) throw new Error("分片传输未完成，请重新选择文件。");
    }
    signal?.throwIfAborted();
    if (result.asset?.id && context.projectId) {
      const link = await fetch(`/api/assets/${encodeURIComponent(result.asset.id)}/use`, {
        method: "POST", headers: { "Content-Type": "application/json" }, signal,
        body: JSON.stringify({ projectId: context.projectId, boardId: context.boardId || "" }),
      });
      if (!link.ok) throw new Error("素材已接收，无法关联当前项目，请检查画布权限。");
    }
    return result;
  }

  function progressText({ phase, completed, total }) {
    if (phase === "checking") return "正在核对素材";
    if (phase === "upload" && completed === total) return "正在入库";
    return `${phase === "hash" ? "正在计算摘要" : "正在上传"} ${Math.floor(completed * 100 / total)}%`;
  }
  window.ManagedMediaUpload = Object.freeze({ hashFile, preflight, upload, progressText });
})();
