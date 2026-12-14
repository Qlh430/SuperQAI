const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { mediaReferenceKey } = require("./canvas-media-references");

const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;

function stableThumbnailKey(source) {
  return crypto.createHash("sha256").update(normalizeSource(source)).digest("hex").slice(0, 32);
}

function normalizeSource(source) {
  const value = String(source || "").trim();
  if (
    !value
    || value.includes("\0")
    || value.startsWith("../")
    || value.startsWith("..\\")
    || value.includes("/../")
    || value.includes("\\..\\")
  ) {
    throw new Error("Invalid thumbnail source.");
  }
  return value;
}

function readRegistry(dataFile) {
  try {
    if (!fs.existsSync(dataFile)) return Object.create(null);
    const value = JSON.parse(fs.readFileSync(dataFile, "utf8") || "{}");
    return value && typeof value === "object" && !Array.isArray(value)
      ? Object.assign(Object.create(null), value)
      : Object.create(null);
  } catch {
    return Object.create(null);
  }
}

function createThumbnailStore({ outputDir, dataFile, maxBytes = DEFAULT_MAX_BYTES, managedThumbnail }) {
  const resolvedOutputDir = path.resolve(outputDir);
  const thumbnailsDir = path.join(resolvedOutputDir, "thumbnails");
  const resolvedDataFile = path.resolve(dataFile);
  const resolvedMaxBytes = Math.max(1, Number(maxBytes) || DEFAULT_MAX_BYTES);
  fs.mkdirSync(thumbnailsDir, { recursive: true });
  if (fs.lstatSync(thumbnailsDir).isSymbolicLink() || fs.lstatSync(resolvedOutputDir).isSymbolicLink())
    throw new Error("缩略图目录不能为链接。");
  fs.mkdirSync(path.dirname(resolvedDataFile), { recursive: true });
  let registry = readRegistry(resolvedDataFile);
  const thumbnailSources = new Map();
  const thumbnailsByObject = new Map();
  function indexThumbnails() {
    thumbnailSources.clear();
    thumbnailsByObject.clear();
    for (const [source, item] of Object.entries(registry)) {
      if (item?.thumbnailUrl?.startsWith("/output/thumbnails/") && !item.lightweight) thumbnailSources.set(item.thumbnailUrl, source);
      if (item?.objectKey) thumbnailsByObject.set(item.objectKey, source);
    }
  }
  indexThumbnails();

  function writeRegistry() {
    indexThumbnails();
    const temporary = `${resolvedDataFile}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(registry, null, 2));
    fs.renameSync(temporary, resolvedDataFile);
  }

  function resolveUrlPath(urlPath) {
    const value = String(urlPath || "");
    if (!/^\/output\/thumbnails\/[a-f0-9]{32}\.(?:webp|jpg)$/i.test(value)) return "";
    const source = thumbnailSources.get(value);
    const item = registry[source];
    if (item?.objectKey) {
      try {
        const object = managedThumbnail?.(source, false);
        if (!object || !item.objectKey.startsWith(`${object.key}:`)) return "";
        const file = path.join(object.dir, stableThumbnailKey(item.objectKey) + path.extname(value));
        const stat = fs.lstatSync(file);
        return stat.isFile() && stat.nlink === 1 ? file : "";
      } catch { return ""; }
    }
    const relative = decodeURIComponent(value.slice("/output/".length)).replace(/\\/g, "/");
    const resolved = path.resolve(resolvedOutputDir, relative);
    const prefix = `${resolvedOutputDir}${path.sep}`;
    return resolved.startsWith(prefix) ? resolved : "";
  }

  function persist(source, item) {
    registry[source] = item;
    writeRegistry();
    return { ...item };
  }

  function objectKey(source, maxSide, mimeType) {
    const object = managedThumbnail?.(source, false);
    return object ? `${object.key}:${maxSide}:${mimeType}:encode-v1` : "";
  }

  // A poster is served through its own logical source's ACL on every read.
  // Only the derivative files are shared, never a grant or a public URL.
  function poster(source, timeMs, size) {
    if (![320, 720, 1440].includes(size) || !Number.isSafeInteger(timeMs) || timeMs < 0 || timeMs > 86400000) {
      throw new Error("无效的视频封面规格。");
    }
    const object = managedThumbnail?.(source, false);
    if (!object || object.kind !== "video") return null;
    const key = stableThumbnailKey(`${object.key}:poster:${timeMs}:${size}:webp:sharp-q76-v1`);
    const destination = dir => path.join(dir, key + ".webp");
    function read() {
      if (!object.dir) return null;
      const target = destination(object.dir);
      try {
        for (const file of [target, target + ".sha256"]) {
          const stat = fs.lstatSync(file);
          if (!stat.isFile() || stat.nlink !== 1 || stat.size > resolvedMaxBytes) return null;
        }
        const bytes = fs.readFileSync(target);
        return crypto.createHash("sha256").update(bytes).digest("hex") === fs.readFileSync(target + ".sha256", "utf8") ? bytes : null;
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        return null;
      }
    }
    function save(buffer) {
      const current = managedThumbnail(source, true);
      if (!buffer.length || buffer.length > resolvedMaxBytes || current?.key !== object.key) throw new Error("视频封面写入失败。");
      const target = destination(current.dir);
      for (const [name, data] of [[target, buffer], [target + ".sha256", crypto.createHash("sha256").update(buffer).digest("hex")]]) {
        const temp = name + "." + crypto.randomUUID() + ".part";
        fs.writeFileSync(temp, data, { flag: "wx" });
        try { fs.renameSync(temp, name); }
        finally { if (fs.existsSync(temp)) fs.unlinkSync(temp); }
      }
    }
    return { key, read, save };
  }

  function lookup(source, maxSide, mimeType = "image/webp") {
    let normalized;
    try {
      normalized = normalizeSource(source);
    } catch {
      return null;
    }
    const item = registry[normalized];
    if (!item || typeof item !== "object" ||
        (maxSide && item.objectKey && item.objectKey !== objectKey(normalized, maxSide, mimeType))) {
      if (!maxSide) return null;
      let key;
      try { key = objectKey(normalized, maxSide, mimeType); } catch { return null; }
      const sharedSource = thumbnailsByObject.get(key);
      const shared = sharedSource && lookup(sharedSource);
      if (!shared) return null;
      const extension = path.extname(shared.thumbnailUrl);
      return persist(normalized, { ...shared, source: normalized,
        thumbnailUrl: `/output/thumbnails/${stableThumbnailKey(normalized)}${extension}` });
    }
    if (!item.lightweight) {
      const filePath = resolveUrlPath(item.thumbnailUrl);
      let valid = false;
      try {
        const stat = fs.lstatSync(filePath);
        valid = stat.isFile() && stat.nlink === 1 && stat.size > 0 && (!item.encodedBytes || item.encodedBytes === stat.size);
        if (valid && item.digest && stat.mtimeMs !== item.mtimeMs)
          valid = crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex") === item.digest;
      } catch { /* A missing derivative can be rebuilt from the original. */ }
      if (!valid) {
        delete registry[normalized];
        writeRegistry();
        return null;
      }
    }
    return { ...item };
  }

  function save({ source, buffer, mimeType, width = 0, height = 0, lightweight = false, maxSide = 0 }) {
    const normalized = normalizeSource(source);
    const dimensions = {
      width: Math.max(0, Number(width) || 0),
      height: Math.max(0, Number(height) || 0),
      ...(maxSide > 0 ? { maxSide: Number(maxSide) } : {}),
    };
    if (lightweight) {
      return persist(normalized, {
        source: normalized,
        thumbnailUrl: normalized,
        ...dimensions,
        lightweight: true,
        updatedAt: Date.now(),
      });
    }
    if (!["image/webp", "image/jpeg"].includes(mimeType)) {
      throw new Error("Unsupported thumbnail type.");
    }
    if (!Buffer.isBuffer(buffer) || !buffer.length || buffer.length > resolvedMaxBytes) {
      throw new Error("Thumbnail is empty or too large.");
    }
    const extension = mimeType === "image/jpeg" ? ".jpg" : ".webp";
    const filename = `${stableThumbnailKey(normalized)}${extension}`;
    const existing = lookup(normalized, maxSide, mimeType);
    if (existing?.objectKey && existing.objectKey === objectKey(normalized, maxSide, mimeType)) return existing;
    const object = managedThumbnail?.(normalized, true);
    const key = object ? `${object.key}:${maxSide}:${mimeType}:encode-v1` : "";
    const target = object ? path.join(object.dir, stableThumbnailKey(key) + extension) : path.join(thumbnailsDir, filename);
    const temporary = target + "." + crypto.randomUUID() + ".part";
    fs.writeFileSync(temporary, buffer, { flag: "wx" });
    fs.renameSync(temporary, target);
    return persist(normalized, {
      source: normalized,
      encodedBytes: buffer.length,
      digest: crypto.createHash("sha256").update(buffer).digest("hex"),
      mtimeMs: fs.statSync(target).mtimeMs,
      thumbnailUrl: `/output/thumbnails/${filename}`,
      ...(key ? { objectKey: key } : {}),
      ...dimensions,
      lightweight: false,
      updatedAt: Date.now(),
    });
  }

  function remove(source) {
    let normalized;
    try {
      normalized = normalizeSource(source);
    } catch {
      return false;
    }
    const item = registry[normalized];
    if (!item) return false;
    const filePath = item.lightweight ? "" : resolveUrlPath(item.thumbnailUrl);
    delete registry[normalized];
    if (!item.objectKey && filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath);
    writeRegistry();
    return true;
  }

  function removeCanonical(source) {
    const key = mediaReferenceKey(source);
    if (!key) return false;
    let removed = false;
    for (const original of Object.keys(registry)) if (mediaReferenceKey(original) === key) removed = remove(original) || removed;
    return removed;
  }

  return {
    removeCanonical,
    sourceForThumbnail: (url) => thumbnailSources.get(String(url)) || null,
    poster,
    lookup,
    objectKey,
    save,
    remove,
    resolveUrlPath,
    resolveManagedUrlPath: url => {
      const source = thumbnailSources.get(url);
      return registry[source]?.objectKey ? resolveUrlPath(url) : undefined;
    },
  };
}

module.exports = {
  createThumbnailStore,
  stableThumbnailKey,
};
