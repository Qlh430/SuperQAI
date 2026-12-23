"use strict";

const defaultFs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");

const RENDERER_LOG_MAX_BYTES = 2 * 1024 * 1024;
const DIAGNOSTIC_STDERR_TAIL_BYTES = 256 * 1024;
const DIAGNOSTIC_STDOUT_TAIL_BYTES = 128 * 1024;
const DIAGNOSTIC_RENDERER_TAIL_BYTES = 128 * 1024;
const DIAGNOSTIC_MAX_FAILED_JOBS = 50;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) {
    c = CRC32_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildZipBuffer(entries = []) {
  const localChunks = [];
  const centralChunks = [];
  let offset = 0;
  const now = new Date();
  const dosTime = ((now.getHours() & 0x1f) << 11) | ((now.getMinutes() & 0x3f) << 5) | ((now.getSeconds() >> 1) & 0x1f);
  const dosDate = (((Math.max(1980, now.getFullYear()) - 1980) & 0x7f) << 9) | (((now.getMonth() + 1) & 0x0f) << 5) | (now.getDate() & 0x1f);

  for (const entry of entries) {
    const nameBuf = Buffer.from(String(entry.name || "file.txt").replace(/\\/g, "/"), "utf8");
    const rawBuf = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(String(entry.content ?? ""), "utf8");
    const compressed = zlib.deflateRawSync(rawBuf, { level: 6 });
    const checksum = crc32(rawBuf);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6);
    localHeader.writeUInt16LE(8, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(rawBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);
    localChunks.push(localHeader, nameBuf, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(rawBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);
    centralChunks.push(centralHeader, nameBuf);

    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralDir = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, centralDir, eocd]);
}

function sanitizeDiagnosticText(raw, maxLength = 0) {
  let value = String(raw ?? "")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{6,}\b/gi, "Bearer [REDACTED]")
    .replace(/\b(?:sk|rk|pk|gho|ghp|AIza)[A-Za-z0-9_-]{8,}\b/gi, "[REDACTED_KEY]")
    .replace(/(https?:\/\/)([^\s/?#:@]+:[^@\s/]+@)/gi, "$1[REDACTED]@")
    .replace(
      /((?:["']?(?:api[_ -]?key|access[_ -]?token|refresh[_ -]?token|secret|password|cookie|authorization|x-api-key|session[_ -]?id|encrypted[_a-z]*key)["']?\s*[:=]\s*))(?:"[^"]*"|'[^']*'|[^\s,}&;\r\n]+)/gi,
      "$1[REDACTED]",
    );
  if (maxLength > 0 && value.length > maxLength) {
    value = `${value.slice(0, maxLength)}...[truncated]`;
  }
  return value;
}

function extractHostOnly(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  try {
    const parsed = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
    return String(parsed.hostname || "").slice(0, 120);
  } catch {
    return "";
  }
}

function sanitizeDiagnosticObject(input, depth = 0) {
  if (depth > 6 || input == null) return input;
  if (typeof input === "string") return sanitizeDiagnosticText(input, 2000);
  if (typeof input === "number" || typeof input === "boolean") return input;
  if (Array.isArray(input)) return input.slice(0, 200).map((item) => sanitizeDiagnosticObject(item, depth + 1));
  if (typeof input !== "object") return String(input);
  const forbiddenKey = /(?:api[_-]?key|token|secret|password|cookie|authorization|prompt|image_?url|result_?url|b64_?json|base64)/i;
  const output = {};
  for (const [key, val] of Object.entries(input)) {
    if (forbiddenKey.test(key)) continue;
    output[key] = sanitizeDiagnosticObject(val, depth + 1);
  }
  return output;
}

function readTailText(fs, filePath, maxBytes) {
  try {
    if (!fs.existsSync(filePath)) return "";
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size <= 0) return "";
    const bytesToRead = Math.min(stat.size, Math.max(1, maxBytes));
    const start = Math.max(0, stat.size - bytesToRead);
    const fd = fs.openSync(filePath, "r");
    try {
      const buffer = Buffer.alloc(bytesToRead);
      fs.readSync(fd, buffer, 0, bytesToRead, start);
      let text = buffer.toString("utf8");
      if (start > 0) {
        const nl = text.indexOf("\n");
        if (nl >= 0 && nl < 512) text = text.slice(nl + 1);
      }
      return sanitizeDiagnosticText(text);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return "";
  }
}

function formatCompactTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function requestPathname(req) {
  try {
    return new URL(req?.url || "/", `http://${req?.headers?.host || "localhost"}`).pathname;
  } catch {
    return "/";
  }
}

function createSystemHttpApi({
  fs = defaultFs,
  dataDir,
  port,
  version = require("./package.json").version,
  getLanUrls,
  getAuthContext,
  publicUser,
  authDisabled = false,
  getAuthDisabledUser,
  systemDb,
  requireSuperAdmin,
  backupService,
  readJson,
  sendJson,
  appendAudit,
  getServerComponents,
} = {}) {
  for (const [name, dependency] of Object.entries({
    dataDir,
    getLanUrls,
    getAuthContext,
    publicUser,
    getAuthDisabledUser,
    systemDb,
    requireSuperAdmin,
    backupService,
    readJson,
    sendJson,
    appendAudit,
  })) {
    if (!dependency) throw new TypeError(`System HTTP API requires ${name}.`);
  }
  if (!Number.isFinite(Number(port)) || Number(port) <= 0) {
    throw new TypeError("System HTTP API requires a valid port.");
  }

  function sendMethodNotAllowed(res) {
    sendJson(res, 405, { error: "Method not allowed", code: "method_not_allowed" });
  }

  async function handlePublic(req, res) {
    const requestPath = requestPathname(req);
    if (requestPath === "/api/system/ready") {
      if (req.method !== "GET") {
        sendMethodNotAllowed(res);
        return true;
      }
      sendJson(res, 200, {
        ok: true,
        pid: process.pid,
        version,
        uptime: Math.round(process.uptime()),
        port: Number(port),
        lanUrls: getLanUrls(Number(port)),
      });
      return true;
    }
    if (requestPath !== "/api/system/health") return false;
    if (req.method !== "GET") {
      sendMethodNotAllowed(res);
      return true;
    }

    let freeBytes = null;
    try {
      const stats = fs.statfsSync(dataDir);
      freeBytes = Number(stats.bavail * stats.bsize);
    } catch {}
    const auth = authDisabled
      ? { user: publicUser(getAuthDisabledUser()) }
      : await getAuthContext(req);
    const database = systemDb.quickCheck();
    sendJson(res, database.ok ? 200 : 503, {
      ok: database.ok,
      version,
      uptime: Math.round(process.uptime()),
      port: Number(port),
      dataDir: auth ? dataDir : null,
      freeBytes,
      lanUrls: getLanUrls(Number(port)),
      database: database.result,
    });
    return true;
  }

  function appendRendererErrors(events, userId) {
    const logDir = path.join(dataDir, ".logs");
    fs.mkdirSync(logDir, { recursive: true });
    const logFile = path.join(logDir, "renderer-errors.jsonl");
    const rotatedFile = path.join(logDir, "renderer-errors.1.jsonl");
    try {
      if (fs.existsSync(logFile) && fs.statSync(logFile).size >= RENDERER_LOG_MAX_BYTES) {
        try { if (fs.existsSync(rotatedFile)) fs.unlinkSync(rotatedFile); } catch {}
        fs.renameSync(logFile, rotatedFile);
      }
    } catch {}
    const lines = [];
    for (const raw of events.slice(0, 20)) {
      if (!raw || typeof raw !== "object") continue;
      const entry = {
        at: typeof raw.at === "string" && raw.at.length <= 40 ? raw.at : new Date().toISOString(),
        version: String(raw.version || version || "").slice(0, 40),
        userId: String(userId || "").slice(0, 64),
        clientId: String(raw.clientId || "").slice(0, 80),
        kind: String(raw.kind || "error").slice(0, 40),
        message: sanitizeDiagnosticText(raw.message || "", 600),
        stack: sanitizeDiagnosticText(raw.stack || "", 1600),
        source: sanitizeDiagnosticText(raw.source || "", 240),
        lineno: Number.isFinite(Number(raw.lineno)) ? Math.max(0, Math.trunc(Number(raw.lineno))) : 0,
        colno: Number.isFinite(Number(raw.colno)) ? Math.max(0, Math.trunc(Number(raw.colno))) : 0,
        route: sanitizeDiagnosticText(raw.route || "", 120),
        boardNodeCount: Number.isFinite(Number(raw.boardNodeCount)) ? Math.max(0, Math.trunc(Number(raw.boardNodeCount))) : null,
        scale: Number.isFinite(Number(raw.scale)) ? Number(Number(raw.scale).toFixed(4)) : null,
        count: Math.max(1, Math.min(9999, Math.trunc(Number(raw.count || 1) || 1))),
      };
      if (!entry.message && !entry.stack) continue;
      lines.push(JSON.stringify(entry));
    }
    if (lines.length) {
      fs.appendFileSync(logFile, `${lines.join("\n")}\n`, "utf8");
    }
    return lines.length;
  }

  function collectRecentFailedJobs({ hours, ownerUserId, isSuperAdmin }) {
    const cutoff = Date.now() - hours * 3600 * 1000;
    const records = [];
    const readJsonSafe = (filePath) => {
      try {
        if (!fs.existsSync(filePath)) return null;
        return JSON.parse(fs.readFileSync(filePath, "utf8") || "null");
      } catch {
        return null;
      }
    };

    const imageJobsDoc = readJsonSafe(path.join(dataDir, "image-jobs.json"));
    const imageJobs = imageJobsDoc?.jobs && typeof imageJobsDoc.jobs === "object" ? Object.values(imageJobsDoc.jobs) : [];
    for (const job of imageJobs) {
      if (!job || !["failed", "unknown", "sync_failed"].includes(String(job.state || ""))) continue;
      if (!isSuperAdmin && String(job.ownerUserId || "") !== String(ownerUserId || "")) continue;
      const ts = Date.parse(job.updatedAt || job.createdAt || "");
      if (Number.isFinite(ts) && ts < cutoff) continue;
      records.push({
        type: "image",
        id: String(job.id || ""),
        state: String(job.state || ""),
        model: String(job.model || ""),
        providerHost: extractHostOnly(job.providerHost || job.remoteTask?.baseUrl || ""),
        upstreamTaskId: String(job.upstreamTaskId || job.remoteTask?.taskId || "").slice(0, 160),
        requestId: String(job.requestId || "").slice(0, 160),
        httpStatus: Number(job.httpStatus || 0),
        code: String(job.code || "").slice(0, 80),
        stage: String(job.stage || "").slice(0, 40),
        createdAt: String(job.createdAt || ""),
        updatedAt: String(job.updatedAt || ""),
        error: sanitizeDiagnosticText(job.error || "", 400),
      });
    }

    const videoJobsDoc = readJsonSafe(path.join(dataDir, "api-video-tasks.json"));
    const videoTasks = Array.isArray(videoJobsDoc?.tasks)
      ? videoJobsDoc.tasks
      : videoJobsDoc?.tasks && typeof videoJobsDoc.tasks === "object"
        ? Object.values(videoJobsDoc.tasks)
        : [];
    for (const task of videoTasks) {
      if (!task || !["failed", "error", "unknown"].includes(String(task.state || task.status || "").toLowerCase())) continue;
      if (!isSuperAdmin && String(task.ownerUserId || task.userId || "") !== String(ownerUserId || "")) continue;
      const ts = Date.parse(task.updatedAt || task.createdAt || "");
      if (Number.isFinite(ts) && ts < cutoff) continue;
      records.push({
        type: "video",
        id: String(task.id || task.taskId || ""),
        state: String(task.state || task.status || "failed"),
        model: String(task.model || task.modelId || ""),
        providerHost: extractHostOnly(task.providerHost || task.baseUrl || task.remoteTask?.baseUrl || ""),
        upstreamTaskId: String(task.upstreamTaskId || task.remoteTask?.taskId || "").slice(0, 160),
        requestId: String(task.requestId || "").slice(0, 160),
        httpStatus: Number(task.httpStatus || 0),
        code: String(task.code || task.errorCode || "").slice(0, 80),
        stage: String(task.stage || "").slice(0, 40),
        createdAt: String(task.createdAt || ""),
        updatedAt: String(task.updatedAt || ""),
        error: sanitizeDiagnosticText(task.error || task.message || "", 400),
      });
    }

    return records
      .sort((a, b) => String(b.updatedAt || b.createdAt).localeCompare(String(a.updatedAt || a.createdAt)))
      .slice(0, DIAGNOSTIC_MAX_FAILED_JOBS);
  }

  function collectProviderHealthSummary(hours) {
    const cutoff = Date.now() - hours * 3600 * 1000;
    const summary = { windowHours: hours, generatedAt: new Date().toISOString(), providers: [] };
    const historyPath = path.join(dataDir, "provider-runtime-history.json");
    let raw;
    try {
      if (!fs.existsSync(historyPath)) return summary;
      raw = JSON.parse(fs.readFileSync(historyPath, "utf8") || "{}");
    } catch {
      return summary;
    }
    const providerBuckets = raw?.providers && typeof raw.providers === "object" ? raw.providers : {};
    const usageBuckets = raw?.usage && typeof raw.usage === "object" ? raw.usage : {};
    const providerIds = new Set([...Object.keys(providerBuckets), ...Object.keys(usageBuckets)]);
    for (const providerId of providerIds) {
      const samples = Array.isArray(providerBuckets[providerId]) ? providerBuckets[providerId] : [];
      const recentSamples = samples.filter((s) => {
        const t = Date.parse(s?.checkedAt || "");
        return Number.isFinite(t) && t >= cutoff;
      });
      const events = Array.isArray(usageBuckets[providerId]) ? usageBuckets[providerId] : [];
      const recentEvents = events.filter((e) => {
        const t = Date.parse(e?.checkedAt || "");
        return Number.isFinite(t) && t >= cutoff;
      });
      if (!recentSamples.length && !recentEvents.length) continue;
      const lastSample = recentSamples.at(-1) || samples.at(-1) || null;
      const byCategory = {};
      const byStatus = {};
      const byModel = {};
      let okCount = 0;
      let failCount = 0;
      let totalLatency = 0;
      for (const ev of recentEvents) {
        if (ev.success) okCount++;
        else {
          failCount++;
          const cat = String(ev.errorCategory || "unknown");
          byCategory[cat] = (byCategory[cat] || 0) + 1;
          const st = String(Number(ev.httpStatus || 0));
          byStatus[st] = (byStatus[st] || 0) + 1;
        }
        totalLatency += Math.max(0, Number(ev.latencyMs || 0));
        const modelKey = String(ev.model || "unknown").slice(0, 80);
        if (!byModel[modelKey]) byModel[modelKey] = { total: 0, ok: 0, fail: 0 };
        byModel[modelKey].total++;
        if (ev.success) byModel[modelKey].ok++;
        else byModel[modelKey].fail++;
      }
      summary.providers.push({
        providerId,
        host: extractHostOnly(lastSample?.baseUrl || ""),
        latestState: String(lastSample?.state || ""),
        latestCheckedAt: String(lastSample?.checkedAt || ""),
        sampleCount: recentSamples.length,
        usageTotal: recentEvents.length,
        usageOk: okCount,
        usageFail: failCount,
        successRate: recentEvents.length ? Number((okCount / recentEvents.length).toFixed(4)) : null,
        avgLatencyMs: recentEvents.length ? Math.round(totalLatency / recentEvents.length) : 0,
        errorCategories: byCategory,
        httpStatuses: byStatus,
        models: byModel,
      });
    }
    return summary;
  }

  function collectRendererErrors(hours) {
    const cutoff = Date.now() - hours * 3600 * 1000;
    const logDir = path.join(dataDir, ".logs");
    const files = [path.join(logDir, "renderer-errors.1.jsonl"), path.join(logDir, "renderer-errors.jsonl")];
    const kept = [];
    for (const file of files) {
      const content = readTailText(fs, file, DIAGNOSTIC_RENDERER_TAIL_BYTES);
      if (!content) continue;
      for (const line of content.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line);
          const ts = Date.parse(parsed.at || "");
          if (Number.isFinite(ts) && ts < cutoff) continue;
          kept.push(JSON.stringify(sanitizeDiagnosticObject(parsed)));
        } catch {
          kept.push(sanitizeDiagnosticText(line, 500));
        }
      }
    }
    const joined = kept.join("\n");
    return joined.length > DIAGNOSTIC_RENDERER_TAIL_BYTES
      ? joined.slice(joined.length - DIAGNOSTIC_RENDERER_TAIL_BYTES)
      : joined;
  }

  function exportDiagnosticsZip({ hours = 24, auth }) {
    const windowHours = Math.max(1, Math.min(168, Number(hours) || 24));
    const isSuperAdmin = String(auth?.user?.role || "") === "superadmin";
    const logDir = path.join(dataDir, ".logs");
    let runtimeDiagnostics = null;
    try {
      const diagPath = path.join(logDir, "runtime-diagnostics.json");
      if (fs.existsSync(diagPath)) {
        runtimeDiagnostics = sanitizeDiagnosticObject(JSON.parse(fs.readFileSync(diagPath, "utf8") || "{}"));
      }
    } catch {}

    const database = systemDb.quickCheck();
    const summary = {
      product: "BenDo",
      version,
      exportedAt: new Date().toISOString(),
      windowHours,
      scope: isSuperAdmin ? "host" : "user",
      platform: os.platform(),
      osRelease: os.release(),
      arch: os.arch(),
      nodeVersion: process.version,
      uptimeSeconds: Math.round(process.uptime()),
      port: Number(port),
      databaseOk: Boolean(database?.ok),
      runtimeDiagnosticsPresent: Boolean(runtimeDiagnostics),
    };

    const entries = [
      { name: "summary.json", content: JSON.stringify(summary, null, 2) },
      { name: "service-stderr-tail.log", content: isSuperAdmin ? readTailText(fs, path.join(logDir, "runtime-service.stderr.log"), DIAGNOSTIC_STDERR_TAIL_BYTES) : "[redacted for non-admin]\n" },
      { name: "service-stdout-tail.log", content: isSuperAdmin ? readTailText(fs, path.join(logDir, "runtime-service.stdout.log"), DIAGNOSTIC_STDOUT_TAIL_BYTES) : "[redacted for non-admin]\n" },
      { name: "runtime-diagnostics.json", content: JSON.stringify(runtimeDiagnostics || {}, null, 2) },
      { name: "renderer-errors.jsonl", content: collectRendererErrors(windowHours) },
      { name: "recent-failed-jobs.json", content: JSON.stringify({ windowHours, jobs: collectRecentFailedJobs({ hours: windowHours, ownerUserId: auth?.user?.id, isSuperAdmin }) }, null, 2) },
      { name: "provider-health-24h.json", content: JSON.stringify(collectProviderHealthSummary(windowHours), null, 2) },
    ];

    return {
      fileName: `BenDo-diagnostics-${formatCompactTimestamp()}.zip`,
      buffer: buildZipBuffer(entries),
    };
  }

  async function handle(req, res) {
    const requestPath = requestPathname(req);
    if (requestPath === "/api/system/client-log") {
      if (req.method !== "POST") {
        sendMethodNotAllowed(res);
        return true;
      }
      const auth = authDisabled
        ? { user: publicUser(getAuthDisabledUser()) }
        : await getAuthContext(req);
      if (!auth?.user) {
        sendJson(res, 401, { error: "请先登录。", code: "unauthorized" });
        return true;
      }
      try {
        const payload = await readJson(req);
        const events = Array.isArray(payload?.events) ? payload.events : (payload && typeof payload === "object" ? [payload] : []);
        const written = appendRendererErrors(events, auth.user.id);
        sendJson(res, 200, { ok: true, written });
      } catch (error) {
        sendJson(res, 400, { error: String(error?.message || "Invalid log payload."), code: "invalid_client_log" });
      }
      return true;
    }
    if (requestPath === "/api/system/diagnostics/export") {
      if (req.method !== "GET") {
        sendMethodNotAllowed(res);
        return true;
      }
      const auth = authDisabled
        ? { user: publicUser(getAuthDisabledUser()) }
        : await getAuthContext(req);
      if (!auth?.user) {
        sendJson(res, 401, { error: "请先登录。", code: "unauthorized" });
        return true;
      }
      try {
        const url = new URL(req?.url || "/", `http://${req?.headers?.host || "localhost"}`);
        const hours = Number(url.searchParams.get("hours") || 24);
        const { fileName, buffer } = exportDiagnosticsZip({ hours, auth });
        res.writeHead(200, {
          "Content-Type": "application/zip",
          "Content-Disposition": `attachment; filename="${fileName}"`,
          "Content-Length": buffer.length,
          "Cache-Control": "private, no-store",
        });
        res.end(buffer);
      } catch (error) {
        sendJson(res, 500, {
          error: String(error?.message || "导出诊断日志失败，请稍后重试。"),
          code: error?.code || "diagnostics_export_failed",
        });
      }
      return true;
    }
    if (
      requestPath !== "/api/admin/backup"
      && requestPath !== "/api/system/backup/status"
      && requestPath !== "/api/system/components"
    ) {
      return false;
    }
    const admin = await requireSuperAdmin(req, res);
    if (!admin) return true;
    try {
      if (requestPath === "/api/system/components" && req.method === "GET") {
        const state = typeof getServerComponents === "function" ? getServerComponents() : null;
        sendJson(res, 200, state || { format: 1, started: false, components: [] });
        return true;
      }
      if (requestPath === "/api/system/backup/status" && req.method === "GET") {
        sendJson(res, 200, { snapshots: backupService.listSnapshots() });
        return true;
      }
      if (requestPath === "/api/admin/backup" && req.method === "POST") {
        const payload = await readJson(req);
        const snapshot = await require("./canvas-media-lifecycle").withMediaMutation(() =>
          backupService.createSnapshot({ includeMedia: payload.includeMedia !== false }));
        appendAudit({
          actorUserId: admin.user.id,
          action: "admin.backup_created",
          targetType: "snapshot",
          targetId: path.basename(snapshot.path),
        });
        sendJson(res, 201, { snapshot });
        return true;
      }
      sendMethodNotAllowed(res);
      return true;
    } catch (error) {
      sendJson(res, 500, {
        error: String(error?.message || "Backup failed."),
        code: error?.code || "backup_failed",
      });
      return true;
    }
  }

  return Object.freeze({ handle, publicHandle: handlePublic });
}

module.exports = {
  createSystemHttpApi,
  buildZipBuffer,
  sanitizeDiagnosticText,
  sanitizeDiagnosticObject,
};
