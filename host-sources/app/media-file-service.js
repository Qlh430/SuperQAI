"use strict";

const defaultCrypto = require("node:crypto");
const defaultFs = require("node:fs");
const path = require("node:path");

const MIME_TYPES = Object.freeze({
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
  ".bin": "application/octet-stream",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
  ".avif": "image/avif",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".mkv": "video/x-matroska",
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".flac": "audio/flac",
  ".ogg": "audio/ogg",
  ".opus": "audio/opus",
  ".weba": "audio/webm",
});

const MEDIA_EXTENSIONS = Object.freeze([
  "png",
  "jpg",
  "jpeg",
  "webp",
  "gif",
  "bmp",
  "avif",
  "mp4",
  "webm",
  "mov",
  "mkv",
  "wav",
  "mp3",
  "m4a",
  "aac",
  "flac",
  "ogg",
  "opus",
  "weba",
]);

const VIDEO_MEDIA_EXTENSIONS = Object.freeze(["mp4", "webm", "mov", "mkv"]);

function createMediaFileService({
  outputDir,
  publicDir,
  fetchImpl,
  maxRequestBytes,
  maxMediaBytes = 800 * 1024 * 1024,
  authorizeLocal,
  mimeTypes = MIME_TYPES,
  crypto = defaultCrypto,
  fs = defaultFs,
  now = Date.now,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
} = {}) {
  for (const [name, dependency] of Object.entries({
    outputDir,
    publicDir,
    fetchImpl,
  })) {
    if (!dependency) throw new TypeError(`Media file service requires ${name}.`);
  }

  function extensionFromContentType(contentType = "") {
    const value = String(contentType || "").toLowerCase();
    if (value.includes("jpeg") || value.includes("jpg")) return "jpg";
    if (value.includes("webp")) return "webp";
    if (value.includes("png")) return "png";
    if (value.includes("gif")) return "gif";
    if (value.includes("image/bmp")) return "bmp";
    if (value.includes("image/avif")) return "avif";
    if (value.includes("quicktime")) return "mov";
    if (value.includes("matroska")) return "mkv";
    if (value.includes("audio/webm")) return "weba";
    if (value.includes("webm")) return "webm";
    if (value.includes("audio/mp4")) return "m4a";
    if (value.includes("mp4")) return "mp4";
    if (value.includes("mpeg")) return "mp3";
    if (value.includes("wav")) return "wav";
    if (value.includes("flac")) return "flac";
    if (value.includes("aac")) return "aac";
    if (value.includes("ogg")) return "ogg";
    return "";
  }

  function extensionFromUrl(url) {
    const source = String(url || "").trim();
    if (!source) return "";
    let pathname = source;
    try {
      pathname = new URL(source).pathname;
    } catch {
      pathname = source.split(/[?#]/, 1)[0];
    }
    const extension = path.extname(pathname).replace(".", "").toLowerCase();
    if (MEDIA_EXTENSIONS.includes(extension)) return extension === "jpeg" ? "jpg" : extension;
    return "";
  }

  function extensionFromFilePath(filePath) {
    const extension = path.extname(String(filePath || "")).replace(".", "").toLowerCase();
    if (MEDIA_EXTENSIONS.includes(extension)) return extension === "jpeg" ? "jpg" : extension;
    return "";
  }

  function decodeHeaderFilename(value) {
    if (!value) return "";
    try {
      return decodeURIComponent(String(value));
    } catch {
      return String(value);
    }
  }

  function inferMediaMimeType(filename, contentType = "") {
    const declared = String(contentType || "").split(";")[0].trim().toLowerCase();
    if (isSupportedMediaMime(declared)) return declared;
    return mimeTypes[path.extname(String(filename || "")).toLowerCase()] || declared;
  }

  function isSupportedMediaMime(value) {
    return /^(image|video|audio)\//i.test(String(value || ""));
  }

  function isVideoMediaUrl(url) {
    const value = String(url || "").trim();
    if (!value) return false;
    if (/^data:video\//i.test(value)) return true;
    return VIDEO_MEDIA_EXTENSIONS.includes(extensionFromUrl(value));
  }

  function buildOutputMediaPath(name = "media", mimeType = "application/octet-stream") {
    const extension = extensionFromContentType(mimeType) || path.extname(String(name || "")).replace(".", "").toLowerCase() || "bin";
    const base = path.basename(String(name || "media"), path.extname(String(name || ""))).replace(/[\\/:*?"<>|]+/g, "-") || "media";
    const filename = `${base}_${now()}_${crypto.randomBytes(4).toString("hex")}.${extension}`;
    return {
      filename,
      filePath: path.join(outputDir, filename),
    };
  }

  function saveBinaryImage(buffer, name = "image", mimeType = "image/png") {
    const target = buildOutputMediaPath(name, mimeType);
    fs.writeFileSync(target.filePath, buffer);
    return {
      filename: target.filename,
      url: `/output/${encodeURIComponent(target.filename)}`,
    };
  }

  function saveBinaryMedia(buffer, name = "media", mimeType = "application/octet-stream") {
    const normalizedMime = inferMediaMimeType(name, mimeType);
    if (!isSupportedMediaMime(normalizedMime)) throw new Error("Only image, video, and audio files are supported.");
    const target = buildOutputMediaPath(name, normalizedMime);
    fs.writeFileSync(target.filePath, buffer);
    return {
      filename: target.filename,
      url: `/output/${encodeURIComponent(target.filename)}`,
      mimeType: normalizedMime,
    };
  }

  // Virtual URLs retain independent ACLs, even when the physical bytes match.
  let storage;
  function managedImporter(db, library) {
    const root = path.resolve(outputDir);
    const users = path.join(path.dirname(db.dbPath), "users");
    const fsp = fs.promises;
    const waiting = [];
    let active = 0;
    const maxAge = 24 * 60 * 60 * 1000;
    const checked = new Map();
    const interrupted = db.flagInterruptedMedia();
    if (interrupted) console.warn("[media] 待核验的中断入库事务", interrupted);

    async function limited(fn) {
      if (active >= 2) {
        if (waiting.length >= 16) throw Object.assign(new Error("媒体入库队列已满，请稍后重试。"), { statusCode: 503 });
        await new Promise(resolve => waiting.push(resolve));
      }
      else active++;
      try { return await fn(); }
      finally {
        if (waiting.length) waiting.shift()();
        else active--;
      }
    }

    function directory(owner, parts, create = false) {
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(owner) || /^(?:con|prn|aux|nul|com\d|lpt\d)$/i.test(owner))
        throw new Error("账户目录标识异常。");
      let dir = path.dirname(users);
      for (const part of ["users", owner, ...parts]) {
        dir = path.join(dir, part);
        if (create && !fs.existsSync(dir)) fs.mkdirSync(dir);
        const info = fs.lstatSync(dir);
        if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("托管目录不能为链接。");
      }
      return dir;
    }

    function objectFile(obj, create = false) {
      const { storage_id:id, owner_user_id:owner, kind, extension:ext, sha256 } = obj;
      if (!/^[a-f0-9-]{36}$/.test(id) || !/^[a-z0-9]{1,10}$/.test(ext) ||
          !/^[a-f0-9]{64}$/.test(sha256) || !["image","video","audio"].includes(kind)) throw new Error("媒体索引异常。");
      if (obj.layout === 1) {
        if (fs.lstatSync(root).isSymbolicLink()) throw new Error("原件目录异常。");
        if (obj.legacy_ref) return legacyPath(obj.legacy_ref);
        return path.join(root, "managed-" + id + "." + ext);
      }
      return path.join(directory(owner, ["originals", kind + "s", sha256.slice(0,2)], create), id + "." + ext);
    }

    function legacyPath(ref) {
      if (!/^\/output\/[^.\\/:?#\x00-\x1f][^\\/:?#\x00-\x1f]*\.[a-z0-9]+$/i.test(ref) ||
          !extensionFromFilePath(ref) || fs.lstatSync(root).isSymbolicLink()) throw new Error("历史原件路径无效。");
      return path.join(root, path.basename(ref));
    }

    // Offline caller supplies approved resource IDs, never filesystem destinations.
    async function indexLegacy(ids, expectedHash) {
      if (!Array.isArray(ids) || !ids.length || !/^[a-f0-9]{64}$/.test(expectedHash)) throw new Error("缺少核验清单。");
      const entries = [];
      for (const id of ids) {
        const record = db.getResource(id);
        if (!record?.ownerUserId || record.deletedAt || record.refType !== "output_media" ||
            db.getUserById(record.ownerUserId)?.status !== "active") throw new Error("历史原件归属不明确。");
        const file = legacyPath(record.refId);
        const stamp = fingerprint(file);
        const digest = crypto.createHash("sha256");
        for await (const block of fs.createReadStream(file)) digest.update(block);
        if (digest.digest("hex") !== expectedHash || fingerprint(file) !== stamp)
          throw new Error("历史原件已变化。");
        entries.push({ record, file, stamp });
      }
      const { file, stamp, record } = entries[0];
      const extension = extensionFromFilePath(file);
      if (entries.some(entry => extensionFromFilePath(entry.file) !== extension ||
          fingerprint(entry.file) !== entry.stamp || db.getResource(entry.record.id)?.refId !== entry.record.refId ||
          entry.record.metadata.mimeType !== record.metadata.mimeType)) throw new Error("历史原件规格或路径已变化。");
      return db.bindLegacyGroup(ids, { storage_id: crypto.randomUUID(), owner_user_id: record.ownerUserId,
        sha256: expectedHash, bytes: fs.statSync(file).size, kind: record.type, extension,
        fingerprint: stamp, verified_at: now(), layout: 1 });
    }

    function fingerprint(file) {
      const st = fs.lstatSync(file, { bigint:true });
      if (!st.isFile() || st.nlink !== 1n || st.isSymbolicLink()) throw new Error("原件路径异常。");
      return [st.dev,st.ino,st.size,st.mtimeNs,st.ctimeNs,st.birthtimeNs].join(":");
    }

    function rememberVerified(id, time) {
      checked.delete(id);
      checked.set(id, time);
      if (checked.size > 1024) checked.delete(checked.keys().next().value);
    }

    function lookup(url) {
      if (!/^\/output\/[^/]+$/.test(url)) return;
      const record = db.getResourceByRef("output_media", url);
      if (!record || record.deletedAt) return;
      const obj = db.mediaObject(record.id);
      if (obj && obj.owner_user_id === record.ownerUserId) return obj;
    }

    function resolve(url) {
      const obj = lookup(url);
      if (!obj) return "";
      try {
        const file = objectFile(obj);
        return fingerprint(file) === obj.fingerprint ? file : "";
      } catch { return ""; }
    }

    async function verify(url) {
      const record = db.getResourceByRef("output_media", url);
      const object = record && lookup(url);
      return object && limited(() => valid(record, object.sha256, object.bytes));
    }

    function thumb(source, create) {
      const obj = lookup(source);
      if (!obj || (obj.layout !== 2 && !obj.legacy_ref)) return;
      let dir;
      try { dir = directory(obj.owner_user_id, ["thumbnails", obj.kind + "s"], create); }
      catch (error) {
        if (error.code === "ENOENT" && !create) {
          return { key: `${obj.storage_id}:${obj.sha256}`, kind: obj.kind };
        }
        throw error;
      }
      return {
        dir,
        kind: obj.kind,
        key: obj.storage_id + ":" + obj.sha256,
      };
    }

    async function valid(record, hash, bytes, critical = false) {
      if (!record || record.deletedAt) return;
      let obj = db.mediaObject(record.id);
      const legacy = !obj;
      if (legacy) {
        const match = /^\/output\/managed-([a-f0-9-]{36})\.([a-z0-9]+)$/.exec(record.refId);
        if (!match || record.metadata.contentHash !== hash) return;
        obj = { storage_id:match[1], owner_user_id:record.ownerUserId, sha256:hash,
          bytes, kind:record.type, extension:match[2], layout:1 };
      }
      if (obj.owner_user_id !== record.ownerUserId || obj.sha256 !== hash || obj.bytes !== bytes) return;
      try {
        const file = objectFile(obj);
        const stamp = fingerprint(file);
        const last = checked.get(obj.storage_id);
        if (critical || !last || stamp !== obj.fingerprint || now() < last || now() - last >= maxAge) {
          const digest = crypto.createHash("sha256");
          let total = 0;
          for await (const block of fs.createReadStream(file)) {
            digest.update(block);
            total += block.length;
          }
          if (total !== bytes || digest.digest("hex") !== hash || fingerprint(file) !== stamp) return;
          obj.fingerprint = stamp;
          obj.verified_at = now();
          if (legacy) db.runInTransaction(() => {
            if (!db.mediaObject(record.id)) db.bindMedia(record.id, obj);
          });
          else db.markMediaVerified(obj.storage_id, stamp, obj.verified_at);
          rememberVerified(obj.storage_id, obj.verified_at);
        }
        return obj;
      } catch (error) {
        if (error.code === "ENOENT") return;
        throw error;
      }
    }

    function result(record) {
      const filename = path.basename(record.refId);
      return { filename, url:"/output/" + encodeURIComponent(filename), mimeType:record.metadata.mimeType || inferMediaMimeType(filename) };
    }

    function register(owner, obj, name, mime, options, taskKey) {
      if (options.plugin) checkScope(owner, options.plugin);
      const filename = "store-" + crypto.randomUUID() + "." + obj.extension;
      const resource = library.registerRecord(owner, { filename, url:"/output/" + filename }, mime, {
        source: options.generated ? "generated" : "upload", originalName:name,
        projectId: options.plugin?.projectId,
        storage: { storageMode:"managed", storageId:obj.storage_id, contentHash:obj.sha256,
          ...(options.plugin ? { pluginId: options.origin, boardId: options.plugin.boardId,
            inputIds: options.plugin.inputIds, mediaInfo: options.plugin.mediaInfo } : {}),
          fileSize:obj.bytes, sourceTaskId:options.taskId || null, parentResourceId:options.parentId || null },
      });
      db.bindMedia(resource.id, obj, taskKey);
      if (options.plugin?.projectId) db.linkAssetProject({ resourceId: resource.id,
        projectId: options.plugin.projectId, boardId: options.plugin.boardId });
      return result(resource);
    }

    async function put(owner, input, name, type, options) {
      const mime = inferMediaMimeType(name, type);
      const kind = mime.split("/")[0];
      if (!isSupportedMediaMime(mime)) throw new Error("不支持该媒体类型。");
      if (!owner || db.getUserById(owner)?.status !== "active") throw new Error("请先登录有效账户。");
      const signal = options.signal;
      signal?.throwIfAborted();
      const limit = Math.min(options.limit || Infinity, maxMediaBytes);
      function assertSize(size) {
        if (size > limit) throw Object.assign(new Error("上传文件超过大小限制。"), { statusCode: 413 });
      }
      assertSize(options.expected);
      const fileExtension = extensionFromFilePath(name);
      const compatibleExtension = mimeTypes[`.${fileExtension}`]?.startsWith(`${kind}/`) ? fileExtension : "";
      const ext = extensionFromContentType(mime) || compatibleExtension ||
        ({ "audio/opus":"opus", "audio/mp3":"mp3" })[mime] || "bin";
      const taskKey = options.taskId && JSON.stringify([owner,options.origin,options.taskId,options.index || 0]);
      const id = crypto.randomUUID();
      let temp, target, published = false, journal = false, committed = false;
      let bytes = 0;
      const digest = crypto.createHash("sha256");
      async function stage(parts, hashInput) {
        const dir = directory(owner, ["temp"], true);
        db.startMediaWrite(id,owner);
        journal = true;
        const staging = path.join(dir,id + ".part");
        const handle = await fsp.open(staging,"wx",0o600);
        temp = staging;
        try {
          for await (const block of parts) {
            signal?.throwIfAborted();
            if (hashInput) {
              bytes += block.length;
              assertSize(bytes);
              digest.update(block);
            }
            let offset = 0;
            while (offset < block.length) {
              const { bytesWritten } = await handle.write(block, offset, block.length - offset);
              if (!bytesWritten) throw new Error("媒体写入中断。");
              offset += bytesWritten;
            }
          }
          if ((await handle.stat()).size !== bytes) throw new Error("写入长度不一致。");
          await handle.sync();
        } finally { await handle.close(); }
      }
      try {
        if (Buffer.isBuffer(input)) {
          bytes = input.length;
          assertSize(bytes);
          digest.update(input);
        } else await stage(typeof input === "function" ? input() : input, true);
        if (!bytes || options.expected != null && options.expected !== bytes) throw new Error("媒体为空或传输不完整。");
        const hash = digest.digest("hex");
        if (options.validate) {
          if (!temp) await stage([input], false);
          await options.validate(temp);
        }
        const replay = taskKey && db.mediaTaskResult(taskKey);
        if (replay && replay.metadata.contentHash !== hash) throw new Error("任务结果内容发生变化，请核对原任务。");
        const prior = replay || db.managedMedia(owner,hash);
        const reusable = await valid(prior,hash,bytes,options.critical);
        signal?.throwIfAborted();
        if (reusable && (replay || !options.generated)) {
          if (prior.type !== kind) throw new Error("文件内容与素材类型冲突。");
          return result(prior);
        }
        if (replay) throw new Error("原任务对应文件异常，已保留历史记录。");
        if (!temp && !reusable) await stage([input],false);
        signal?.throwIfAborted();
        // The transaction also arbitrates another writer that finished during hashing.
        const saved = db.runInTransaction(() => {
          const earlier = taskKey && db.mediaTaskResult(taskKey);
          const current = earlier || db.managedMedia(owner,hash);
          let obj = reusable;
          if (current?.id !== prior?.id || earlier) {
            obj = current && db.mediaObject(current.id);
            if (!obj || obj.owner_user_id !== owner || obj.sha256 !== hash || obj.bytes !== bytes ||
                fingerprint(objectFile(obj)) !== obj.fingerprint) throw new Error("并发结果不一致。");
          }
          if (obj) {
            if (obj.kind !== kind || fingerprint(objectFile(obj)) !== obj.fingerprint) throw new Error("复用原件不匹配。");
            return earlier || !options.generated ? result(current) :
              register(owner,obj,name,current.metadata.mimeType || mime,options,taskKey);
          }
          obj = { storage_id:id,owner_user_id:owner,sha256:hash,bytes,kind,extension:ext,layout:2 };
          target = objectFile(obj,true);
          if (fs.existsSync(target)) throw new Error("存储标识冲突。");
          fs.renameSync(temp,target);
          published = true;
          obj.fingerprint = fingerprint(target);
          obj.verified_at = now();
          const file = register(owner,obj,name,mime,options,taskKey);
          db.indexManagedMedia(owner,hash,db.getResourceByRef("output_media",file.url).id,bytes);
          db.finishMediaWrite(id);
          return file;
        });
        committed = true;
        if (published) rememberVerified(id, now());
        return saved;
      } finally {
        if (published && !committed) await fsp.unlink(target);
        if (temp && !published) await fsp.unlink(temp);
        if (journal && (!published || !committed)) db.finishMediaWrite(id);
      }
    }

    function importManaged(req, input, name, type, options = {}) {
      const owner = req.auth?.user?.id;
      const expected = input === req && req.headers?.["content-length"] != null ? Number(req.headers["content-length"]) : null;
      const generated = req.headers?.["x-media-source"] === "generated";
      if (input === req && typeof req.iterator === "function") {
        input = () => req.iterator({ destroyOnReturn:false });
      }
      return limited(() => put(owner,input,name,type,{ ...options, expected, generated }));
    }
    importManaged.generated = (owner, input, name, type, options = {}) =>
      limited(() => put(owner,input,name,type,{ ...options,generated:true }));

    function checkScope(owner, { projectId, boardId }) {
      if (projectId && db.getCanvasProject(projectId)?.ownerUserId !== owner)
        throw new Error("插件任务项目归属不匹配。");
      if (boardId) {
        const board = db.getResourceByRef("canvas", boardId);
        if (!projectId || !board || board.deletedAt || board.ownerUserId !== owner || board.workspaceId !== projectId)
          throw new Error("插件任务画布归属不匹配。");
      }
    }

    // Bind only trusted host task context. Plugins supply bytes, never a host path or owner.
    importManaged.pluginSink = ({ ownerUserId, taskId, origin, projectId = "", boardId = "", inputIds = [] }) => {
      if (!ownerUserId || !taskId || !origin || !Array.isArray(inputIds)) throw new Error("缺少插件任务归属。");
      const scope = { projectId, boardId, inputIds: Object.freeze([...inputIds]) };
      return async ({ body, url, filename = "result", mimeType, index = 0, signal, mediaInfo = {} }) => {
        const context = { userId: ownerUserId, taskId, origin, ...scope };
        try {
          checkScope(ownerUserId, scope);
          if (db.getUserById(ownerUserId)?.status !== "active") throw new Error("插件任务账户不可用。");
          for (const id of scope.inputIds) await library.getAsset(ownerUserId, id);
          if (!body && /^https?:\/\//i.test(url)) {
            const remote = new URL(url);
            if (remote.username || remote.password) throw new Error("外链不能包含登录信息。");
            return { ...context, status: "external", url, mimeType, kind: mimeType?.split("/")[0] };
          }
          if (!Number.isSafeInteger(index) || index < 0 || typeof filename !== "string" || /[\\/:]/.test(filename) ||
              !body || (!Buffer.isBuffer(body) && typeof body[Symbol.asyncIterator] !== "function"))
            throw new Error("请提供媒体字节流及有效文件名。");
          const info = {};
          for (const key of ["width", "height", "duration", "fps", "channels"])
            if (Number.isFinite(mediaInfo[key]) && mediaInfo[key] > 0) info[key] = mediaInfo[key];
          if (Buffer.isBuffer(body)) Object.assign(info, getImageDimensionsFromBuffer(body));
          else if (mimeType?.startsWith("image/")) {
            const stream = body;
            body = (async function* () {
              const header = Buffer.alloc(65536);
              let used = 0;
              for await (const chunk of stream) {
                if (used < header.length) {
                  const bytes = chunk.subarray(0, header.length - used);
                  header.set(bytes, used);
                  used += bytes.length;
                }
                yield chunk;
              }
              Object.assign(info, getImageDimensionsFromBuffer(header.subarray(0, used)));
            })();
          }
          const saved = await importManaged.generated(ownerUserId, body, filename, mimeType, {
            origin, taskId, index, signal, parentId: scope.inputIds[0], plugin: { ...scope, mediaInfo: info },
          });
          const record = db.getResourceByRef("output_media", saved.url);
          const object = db.mediaObject(record.id);
          return { ...context, ...saved, status: "stored", resourceId: record.id, storageId: object.storage_id,
            kind: object.kind, sha256: object.sha256, bytes: object.bytes, mediaInfo: record.metadata.mediaInfo || info };
        } catch (error) {
          throw Object.assign(error, { persistenceStatus: "failed", taskId });
        }
      };
    };
    importManaged.reuse = (owner, hash, bytes) => limited(async () => {
      if (!owner || db.getUserById(owner)?.status !== "active" || !/^[a-f0-9]{64}$/.test(hash) ||
          !Number.isSafeInteger(bytes) || bytes <= 0) return null;
      const record = db.managedMedia(owner,hash);
      if (record?.ownerUserId !== owner || !(await valid(record,hash,bytes))) return null;
      return result(record);
    });
    importManaged.indexLegacy = indexLegacy;
    storage = { resolve, verify, thumb, lookup, persist: importManaged.generated };
    return importManaged;
  }

  function resolveManaged(url) { return storage?.resolve(url) || ""; }
  function resolveLegacy(url) {
    if (!storage?.lookup(url)?.legacy_ref) return undefined;
    return storage.resolve(url);
  }
  function verifyManaged(url) { return storage?.verify(url); }
  function managedThumbnail(source, create) { return storage?.thumb(source,create); }

  function dataUrlToFile(dataUrl, filename) {
    const match = String(dataUrl || "").match(/^data:(.+?);base64,(.+)$/);
    if (!match) throw new Error("Reference image must be a data URL.");

    const mimeType = match[1];
    const buffer = Buffer.from(match[2], "base64");
    const extension = extensionFromContentType(mimeType) || "jpg";
    const safeName = String(filename || "").includes(".") ? filename : `${filename || "image"}.${extension}`;
    return {
      filename: safeName,
      blob: new Blob([buffer], { type: mimeType }),
    };
  }

  function resolveLocalImageReference(source) {
    let pathname = String(source || "");
    if (/^https?:\/\//i.test(pathname)) {
      try {
        pathname = new URL(pathname).pathname;
      } catch {
        return "";
      }
    }
    if (pathname.startsWith("./")) pathname = `/${pathname.slice(2)}`;
    if (!pathname.startsWith("/")) return "";

    try {
      pathname = decodeURIComponent(pathname);
    } catch {}

    if (pathname.startsWith("/output/")) {
      const leaf = pathname.slice("/output/".length);
      if (!leaf || /[\\/:]/.test(leaf) || leaf.startsWith(".")) throw new Error("需要原始媒体文件。");
      if (/^store-[a-f0-9-]{36}\.[a-z0-9]+$/.test(leaf)) {
        const managed = resolveManaged(pathname);
        if (managed) return managed;
        throw new Error("找不到托管原件，请检查文件完整性。");
      }
      const legacy = resolveLegacy(pathname);
      if (legacy !== undefined) {
        if (!legacy) throw new Error("历史原件缺失或已变化。");
        return legacy;
      }
      const filePath = path.resolve(outputDir, leaf);
      if (fs.existsSync(filePath) && (!fs.lstatSync(filePath).isFile() || fs.statSync(filePath).nlink !== 1)) throw new Error("媒体路径异常。");
      if (filePath.startsWith(path.resolve(outputDir)) && fs.existsSync(filePath)) return filePath;
      throw new Error("Reference image was not found on the server.");
    }

    if (pathname.startsWith("/assets/")) {
      const filePath = path.resolve(publicDir, `.${pathname}`);
      const parts = pathname.slice("/assets/".length).split("/");
      let dir = path.resolve(publicDir, "assets");
      if (fs.existsSync(dir) && !fs.lstatSync(dir).isSymbolicLink() &&
          parts.every(part => {
            if (!part || part.startsWith(".") || /[\\:]/.test(part)) return false;
            dir = path.join(dir, part);
            return fs.existsSync(dir) && !fs.lstatSync(dir).isSymbolicLink();
          }) && dir === filePath && fs.statSync(dir).isFile() && fs.statSync(dir).nlink === 1) return filePath;
      throw new Error("Asset reference image was not found on the server.");
    }

    return "";
  }

  function localImageFileToUpload(filePath, filename) {
    const buffer = fs.readFileSync(filePath);
    const extension = extensionFromFilePath(filePath) || "png";
    const mimeType = mimeTypes[`.${extension}`] || "application/octet-stream";
    const safeName = String(filename || "").includes(".") ? filename : `${filename || "image"}.${extension}`;
    return {
      filename: safeName,
      blob: new Blob([buffer], { type: mimeType }),
    };
  }

  function getPngDimensions(buffer) {
    if (buffer.length < 24 || buffer.toString("ascii", 1, 4) !== "PNG") return null;
    return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  }

  function getJpegDimensions(buffer) {
    let offset = 2;
    while (offset < buffer.length) {
      if (buffer[offset] !== 0xff) return null;
      const marker = buffer[offset + 1];
      const length = buffer.readUInt16BE(offset + 2);
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return { width: buffer.readUInt16BE(offset + 7), height: buffer.readUInt16BE(offset + 5) };
      }
      offset += 2 + length;
    }
    return null;
  }

  function getWebpDimensions(buffer) {
    if (buffer.length < 30 || buffer.toString("ascii", 0, 4) !== "RIFF" || buffer.toString("ascii", 8, 12) !== "WEBP") return null;
    const chunk = buffer.toString("ascii", 12, 16);
    if (chunk === "VP8X") {
      return { width: 1 + buffer.readUIntLE(24, 3), height: 1 + buffer.readUIntLE(27, 3) };
    }
    if (chunk === "VP8 " && buffer.length >= 30) {
      return { width: buffer.readUInt16LE(26) & 0x3fff, height: buffer.readUInt16LE(28) & 0x3fff };
    }
    if (chunk === "VP8L" && buffer.length >= 25) {
      const bits = buffer.readUInt32LE(21);
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
    return null;
  }

  function getDataUrlImageDimensions(dataUrl) {
    const match = String(dataUrl || "").match(/^data:(.+?);base64,(.+)$/);
    if (!match) return null;

    const mimeType = match[1].toLowerCase();
    const buffer = Buffer.from(match[2], "base64");
    if (mimeType.includes("png")) return getPngDimensions(buffer);
    if (mimeType.includes("jpeg") || mimeType.includes("jpg")) return getJpegDimensions(buffer);
    if (mimeType.includes("webp")) return getWebpDimensions(buffer);
    return null;
  }

  function getImageReferenceDimensions(source) {
    const dataUrlDimensions = getDataUrlImageDimensions(source);
    if (dataUrlDimensions) return dataUrlDimensions;

    try {
      const filePath = resolveLocalImageReference(source);
      if (!filePath) return null;
      const buffer = fs.readFileSync(filePath);
      const extension = extensionFromFilePath(filePath);
      if (extension === "png") return getPngDimensions(buffer);
      if (extension === "jpg" || extension === "jpeg") return getJpegDimensions(buffer);
      if (extension === "webp") return getWebpDimensions(buffer);
    } catch {}

    return null;
  }

  function getImageDimensionsFromBuffer(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length < 24) return null;
    if (buffer.readUInt32BE(0) === 0x89504e47 && buffer.toString("ascii", 12, 16) === "IHDR") {
      return {
        width: buffer.readUInt32BE(16),
        height: buffer.readUInt32BE(20),
      };
    }
    if (buffer[0] === 0xff && buffer[1] === 0xd8) {
      let offset = 2;
      while (offset + 9 < buffer.length) {
        if (buffer[offset] !== 0xff) {
          offset += 1;
          continue;
        }
        const marker = buffer[offset + 1];
        const length = buffer.readUInt16BE(offset + 2);
        if (length < 2) break;
        if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
          return {
            width: buffer.readUInt16BE(offset + 7),
            height: buffer.readUInt16BE(offset + 5),
          };
        }
        offset += 2 + length;
      }
    }
    return null;
  }

  function decodeImageBase64(value) {
    const source = String(value || "");
    const commaIndex = source.indexOf(",");
    const payload = source.startsWith("data:") && commaIndex >= 0 ? source.slice(commaIndex + 1) : source;
    return Buffer.from(payload, "base64");
  }

  async function fetchWithTimeout(url, options = {}, timeoutMs = 60_000) {
    const timeoutSignal = AbortSignal.timeout(Math.max(1, Number(timeoutMs) || 60_000));
    const signal = options.signal
      ? AbortSignal.any([options.signal, timeoutSignal])
      : timeoutSignal;
    return fetchImpl(url, { ...options, signal });
  }

  async function fetchBufferResponseWithTimeout(url, options = {}, timeoutMs = 60_000) {
    const controller = new AbortController();
    const timer = setTimeoutFn(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(url, {
        ...options,
        signal: options.signal || controller.signal,
      });
      const buffer = Buffer.from(await response.arrayBuffer());
      return { response, buffer };
    } finally {
      clearTimeoutFn(timer);
    }
  }

  async function saveRemoteVideo(remoteUrl, prefix = "api_video_", options = {}) {
    const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 300_000;
    if (storage && options.ownerUserId) {
      const signal = AbortSignal.timeout(timeoutMs);
      const response = await fetchImpl(remoteUrl, { signal, ...(options.headers ? { headers: options.headers } : {}) });
      if (!response.ok || !response.body) throw new Error(`视频下载失败：HTTP ${response.status}。`);
      const contentType = response.headers.get("content-type") || "";
      const extension = extensionFromContentType(contentType) || extensionFromUrl(remoteUrl) || "mp4";
      if (!VIDEO_MEDIA_EXTENSIONS.includes(extension) || /^(text\/|application\/(?:json|xml))/i.test(contentType)) {
        await response.body.cancel();
        throw new Error("远端响应不是可用的视频文件。");
      }
      const saved = await storage.persist(options.ownerUserId, response.body, `${prefix}.${extension}`,
        mimeTypes[`.${extension}`], { ...options, signal, origin: "api-video" });
      return saved.url;
    }
    const { response, buffer } = await fetchBufferResponseWithTimeout(
      remoteUrl,
      options.headers ? { headers: options.headers } : {},
      timeoutMs,
    );
    if (!response.ok) throw new Error(`Video download failed: ${response.status}`);
    const contentType = response.headers.get("content-type") || "";
    const extension = extensionFromContentType(contentType) || extensionFromUrl(remoteUrl) || "mp4";
    if (!VIDEO_MEDIA_EXTENSIONS.includes(extension)) return "";
    const filename = `${prefix}${now()}_${crypto.randomBytes(4).toString("hex")}.${extension}`;
    fs.writeFileSync(path.join(outputDir, filename), buffer);
    return `/output/${filename}`;
  }

  function assertMediaKind(mimeType, kind) {
    const expected = kind === "audio" ? "audio/" : kind === "video" ? "video/" : "image/";
    if (!String(mimeType || "").toLowerCase().startsWith(expected)) {
      throw new Error(`Reference ${kind} has an unsupported media type: ${mimeType || "unknown"}.`);
    }
  }

  async function imageReferenceToFile(url, filename, options = {}) {
    const source = String(url || "");
    if (source.startsWith("data:")) return dataUrlToFile(source, filename);

    const pathname = /^https?:\/\//i.test(source) ? new URL(source).pathname : source.replace(/^\.\//, "/");
    if (pathname.startsWith("/output/")) await authorizeLocal?.(pathname);
    const localPath = resolveLocalImageReference(source);
    if (localPath) {
      return localImageFileToUpload(localPath, filename);
    }

    if (/^https?:\/\//i.test(source)) {
      const response = await fetchWithTimeout(source, { signal: options.signal }, 20_000);
      if (!response.ok) throw new Error(`Reference image download failed: ${response.status}`);
      const mimeType = response.headers.get("content-type") || "image/png";
      const extension = extensionFromContentType(mimeType) || extensionFromUrl(source) || "png";
      const safeName = String(filename || "").includes(".") ? filename : `${filename || "image"}.${extension}`;
      return {
        filename: safeName,
        blob: new Blob([Buffer.from(await response.arrayBuffer())], { type: mimeType }),
      };
    }

    throw new Error("Reference image must be a data URL, /output URL, or http URL.");
  }

  async function mediaReferenceToFile(url, filename, kind = "image") {
    const source = String(url || "");
    if (source.startsWith("data:")) {
      const file = dataUrlToFile(source, filename);
      assertMediaKind(file.blob.type, kind);
      return file;
    }

    if (source.startsWith("/output/")) await authorizeLocal?.(source);
    const localPath = source.startsWith("/output/") ? resolveLocalImageReference(source) : "";
    if (localPath) {
      const extension = extensionFromFilePath(localPath) || path.extname(filename || "").replace(".", "");
      const mimeType = mimeTypes[`.${extension}`] || "application/octet-stream";
      assertMediaKind(mimeType, kind);
      const buffer = fs.readFileSync(localPath);
      return { filename, blob: new Blob([buffer], { type: mimeType }) };
    }

    throw new Error(`Reference ${kind} must be a data URL or /output URL.`);
  }

  async function readBodyBuffer(req, maxBytes = maxRequestBytes) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on("data", (chunk) => {
        size += chunk.length;
        if (size > maxBytes) {
          reject(new Error(`Request body too large. Current limit is ${Math.round(maxBytes / 1024 / 1024)}MB.`));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => resolve(Buffer.concat(chunks)));
      req.on("error", reject);
    });
  }

  return Object.freeze({
    mimeTypes,
    videoMediaExtensions: VIDEO_MEDIA_EXTENSIONS,
    extensionFromContentType,
    extensionFromUrl,
    extensionFromFilePath,
    decodeHeaderFilename,
    inferMediaMimeType,
    isSupportedMediaMime,
    isVideoMediaUrl,
    buildOutputMediaPath,
    managedImporter,
    resolveManaged,
    resolveLegacy,
    verifyManaged,
    managedThumbnail,
    buildOutputImagePath: buildOutputMediaPath,
    saveBinaryImage,
    saveBinaryMedia,
    saveRemoteVideo,
    dataUrlToFile,
    resolveLocalImageReference,
    localImageFileToUpload,
    getImageReferenceDimensions,
    getImageDimensionsFromBuffer,
    decodeImageBase64,
    fetchWithTimeout,
    fetchBufferResponseWithTimeout,
    imageReferenceToFile,
    mediaReferenceToFile,
    readBodyBuffer,
  });
}

module.exports = {
  MIME_TYPES,
  MEDIA_EXTENSIONS,
  VIDEO_MEDIA_EXTENSIONS,
  createMediaFileService,
};
