"use strict";

const path = require("node:path");

function requestPathname(req) {
  try {
    return new URL(req?.url || "/", `http://${req?.headers?.host || "localhost"}`).pathname;
  } catch {
    return "/";
  }
}

function createThumbnailHttpApi({
  thumbnailStore,
  serverThumbnails,
  assertOutputMediaRead,
  readBodyBuffer,
  registerSavedMedia,
  sendJson,
  sendError,
} = {}) {
  if (!thumbnailStore || typeof thumbnailStore.lookup !== "function" || typeof thumbnailStore.save !== "function") {
    throw new TypeError("Thumbnail HTTP API requires a thumbnail store.");
  }
  if (!serverThumbnails || typeof serverThumbnails.ensure !== "function") {
    throw new TypeError("Thumbnail HTTP API requires the server thumbnail service.");
  }
  if (typeof assertOutputMediaRead !== "function" || typeof readBodyBuffer !== "function") {
    throw new TypeError("Thumbnail HTTP API requires media access helpers.");
  }
  if (typeof registerSavedMedia !== "function") throw new TypeError("Thumbnail HTTP API requires media registration.");
  if (typeof sendJson !== "function" || typeof sendError !== "function") {
    throw new TypeError("Thumbnail HTTP API requires HTTP helpers.");
  }

  const pendingPosters = new Map();
  async function videoPoster(req, res, requestUrl, userId) {
    const params = requestUrl.searchParams;
    const source = params.get("source") || "";
    const size = Number(params.get("size") || 1440);
    const time = Number(params.get("ms") || 0);
    if (!source.startsWith("/output/") || !["GET", "POST"].includes(req.method))
      return sendJson(res, 400, { error: "请使用已入库的视频。" });
    const access = await assertOutputMediaRead(userId, source);
    const cache = thumbnailStore.poster(access.resource.refId, time, size);
    const headers = { "Cache-Control": "private, no-store" };
    if (!cache) return sendJson(res, 200, { localOnly: true }, headers);
    const owner = access.resource.ownerUserId === userId;
    if (req.method === "GET") {
      const data = cache.read();
      if (data) {
        res.writeHead(200, { "Cache-Control": "private, max-age=86400", "Content-Type": "image/webp", "Content-Length": data.length });
        return res.end(data);
      }
      if (!owner) return sendJson(res, 200, { localOnly: true }, headers);
      const now = Date.now();
      for (const [key, entry] of pendingPosters) if (entry.until <= now) pendingPosters.delete(key);
      if (pendingPosters.has(cache.key)) return sendJson(res, 202, { pending: true }, headers);
      if (pendingPosters.size >= 64) return sendJson(res, 200, { localOnly: true }, headers);
      const id = require("node:crypto").randomUUID();
      pendingPosters.set(cache.key, { id, source, until: now + 10000 });
      return sendJson(res, 200, { id }, headers);
    }
    const pending = pendingPosters.get(cache.key);
    if (!owner || !pending || pending.id !== req.headers["x-poster-id"] || pending.source !== source ||
        pending.writing || pending.until <= Date.now()) return sendJson(res, 409, { error: "封面任务已结束。" }, headers);
    pending.writing = true;
    try {
      const buffer = await readBodyBuffer(req, 4 * 1024 * 1024);
      const image = require("sharp")(buffer, { limitInputPixels: size * size });
      const metadata = await image.metadata();
      if (metadata.format !== "webp" || metadata.width > size || metadata.height > size) throw new Error("视频封面规格错误。");
      const encoded = await image.webp({ quality: 76 }).toBuffer();
      await assertOutputMediaRead(userId, source);
      if (pendingPosters.get(cache.key) === pending) cache.save(encoded);
      sendJson(res, 200, { saved: true }, headers);
    } finally {
      if (pendingPosters.get(cache.key) === pending) pendingPosters.delete(cache.key);
    }
  }

  async function handle(req, res) {
    if (!requestPathname(req).startsWith("/api/image-thumbnails")) return false;
    const userId = req?.auth?.user?.id;
    try {
      if (!userId) {
        throw Object.assign(new Error("Authentication required"), {
          code: "unauthorized",
          statusCode: 401,
        });
      }
      const requestUrl = new URL(req.url, "http://localhost");
      if (requestUrl.pathname === "/api/image-thumbnails/poster") {
        await videoPoster(req, res, requestUrl, userId);
        return true;
      }
      if (req.method === "GET") {
        const source = requestUrl.searchParams.get("source") || "";
        if (!source) {
          sendJson(res, 400, { error: "Missing thumbnail source." });
          return true;
        }
        if (source.startsWith("/output/")) await assertOutputMediaRead(userId, source);
        let item = thumbnailStore.lookup(source);
        if (source.startsWith("/output/")) {
          // Generate locally before asking any LAN browser to transfer a full 4K original.
          // ensure also refreshes previews created with an older size profile.
          item = await serverThumbnails.ensure(source).catch(() => null);
        }
        if (item?.thumbnailUrl?.startsWith("/output/") && !source.startsWith("/output/")) {
          await assertOutputMediaRead(userId, item.thumbnailUrl);
        }
        sendJson(res, 200, { item }, { "Cache-Control": "no-store" });
        return true;
      }

      if (req.method === "POST") {
        try {
          const source = decodeHeaderFilename(req.headers["x-source-url"]);
          if (source.startsWith("/output/")) await assertOutputMediaRead(userId, source);
          else {
            const existing = thumbnailStore.lookup(source);
            if (existing?.thumbnailUrl?.startsWith("/output/")) await assertOutputMediaRead(userId, existing.thumbnailUrl);
          }
          const lightweight = String(req.headers["x-thumbnail-lightweight"] || "").toLowerCase() === "true";
          const mimeType = String(req.headers["content-type"] || "image/webp").split(";")[0].trim().toLowerCase();
          const buffer = lightweight ? Buffer.alloc(0) : await readBodyBuffer(req, 2 * 1024 * 1024);
          const item = thumbnailStore.save({
            source,
            buffer,
            mimeType,
            width: Number(req.headers["x-image-width"] || 0),
            height: Number(req.headers["x-image-height"] || 0),
            lightweight,
          });
          if (!source.startsWith("/output/") && item.thumbnailUrl.startsWith("/output/") && !item.lightweight) {
            await registerSavedMedia(
              { auth: req.auth },
              { url: item.thumbnailUrl, filename: path.basename(item.thumbnailUrl) },
              mimeType,
            );
          }
          sendJson(res, 200, { item });
        } catch (error) {
          sendJson(res, Number(error?.statusCode || 400), { error: error.message, code: error?.code });
        }
        return true;
      }

      sendJson(res, 405, { error: "Method not allowed" });
      return true;
    } catch (error) {
      sendError(res, error);
      return true;
    }
  }

  return Object.freeze({ handle });
}

function decodeHeaderFilename(value) {
  if (!value) return "";
  try {
    return decodeURIComponent(String(value));
  } catch {
    return String(value);
  }
}

module.exports = { createThumbnailHttpApi };
