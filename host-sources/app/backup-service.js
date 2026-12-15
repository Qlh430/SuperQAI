"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const BACKUP_FORMAT_VERSION = 1;

function databaseSchema(file) {
  const connection = new DatabaseSync(file, { readOnly: true });
  try {
    if (!connection.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_meta'").get()) return 0;
    const version = connection.prepare("SELECT version FROM schema_meta WHERE singleton=1").get()?.version;
    if (!Number.isSafeInteger(version)) throw new Error("数据库版本信息不完整。");
    return version;
  } finally { connection.close(); }
}

function hashFile(filePath) {
  const hash = crypto.createHash("sha256");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  const fd = fs.openSync(filePath, "r");
  try {
    let length;
    while ((length = fs.readSync(fd, buffer, 0, buffer.length, null))) hash.update(buffer.subarray(0, length));
    return hash.digest("hex");
  } finally { fs.closeSync(fd); }
}

function safeTimestamp(date) {
  return date.toISOString().replace(/[:.]/g, "-");
}

function listFiles(directory) {
  if (!fs.existsSync(directory)) return [];
  const output = [];
  const visit = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) visit(fullPath);
      else if (entry.isFile()) output.push(fullPath);
    }
  };
  visit(directory);
  return output.sort();
}

function isInside(parent, candidate) {
  const relative = path.relative(path.resolve(parent), path.resolve(candidate));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function copyTree(source, destination, filter, copied) {
  if (!filter(source)) return;
  const stat = fs.lstatSync(source);
  if (stat.isSymbolicLink()) throw new Error("备份目录包含链接，请检查数据路径。");
  if (stat.isDirectory()) {
    fs.mkdirSync(destination, { recursive: true });
    for (const entry of fs.readdirSync(source)) {
      copyTree(path.join(source, entry), path.join(destination, entry), filter, copied);
    }
    return;
  }
  if (stat.isFile()) {
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(source, destination);
    copied?.();
  }
}

function createBackupService({ db, dataDir, backupDir, clock = () => new Date() } = {}) {
  if (!db?.dbPath) throw new TypeError("Backup service requires the system database repository.");
  if (!dataDir || !backupDir) throw new TypeError("Backup service requires dataDir and backupDir.");
  const resolvedDataDir = path.resolve(dataDir);
  const resolvedBackupDir = path.resolve(backupDir);
  fs.mkdirSync(resolvedDataDir, { recursive: true });
  fs.mkdirSync(resolvedBackupDir, { recursive: true });

  function currentDate() {
    const value = clock();
    const date = value instanceof Date ? value : new Date(value);
    if (!Number.isFinite(date.getTime())) throw new TypeError("Backup clock returned an invalid date.");
    return date;
  }

  function snapshotDatabase(sourcePath, destination) {
    if (fs.lstatSync(sourcePath).isSymbolicLink()) throw new Error("数据库路径不能为链接。");
    const source = new DatabaseSync(sourcePath, { readOnly: true, timeout: 5000 });
    try {
      source.prepare("VACUUM INTO ?").run(destination);
    } finally { source.close(); }
  }

  function createSnapshot({ includeMedia = true, kind = "snapshot", includeFiles, upgrade, checkSpace, progress, stagingName } = {}) {
    const createdAt = currentDate();
    const prefix = kind === "pre-restore" ? "pre-restore" : "snapshot";
    let snapshotPath = path.join(resolvedBackupDir, `${prefix}-${safeTimestamp(createdAt)}`);
    let suffix = 1;
    while (fs.existsSync(snapshotPath)) snapshotPath = path.join(resolvedBackupDir, `${prefix}-${safeTimestamp(createdAt)}-${suffix++}`);
    if (stagingName) {
      if (!upgrade || !/^\.upgrade-[a-f0-9]{24}$/.test(stagingName)) throw Error("升级备份临时目录无效。");
      snapshotPath = path.join(resolvedBackupDir, stagingName);
    }
    fs.mkdirSync(snapshotPath, { recursive: false });

    const snapshotDbPath = path.join(snapshotPath, "system.sqlite");

    const dataSnapshotPath = path.join(snapshotPath, "data");
    const canvas = path.join(resolvedDataDir, "canvas.db");
    const includeCanvas = (!includeFiles || includeFiles.includes("canvas.db")) && fs.existsSync(canvas);
    const includePath = sourcePath => {
      const resolved = path.resolve(sourcePath);
      if (isInside(resolvedBackupDir, resolved)) return false;
      const relative = path.relative(resolvedDataDir, resolved).replace(/\\/g, "/");
      if (!relative) return true;
      if (upgrade && /^\.logs(?:\/|$)/.test(relative)) return false;
      if (relative === ".env" || relative.startsWith("tmp/") || relative.startsWith("cache/")) return false;
      if (/^users\/[^/]+\/(?:temp|cache)(?:\/|$)/.test(relative)) return false;
      if (/^(?:system\.sqlite|canvas\.db)(?:-(?:wal|shm|journal))?$/i.test(relative) || /^(?:\.tmp|\.desktop)(?:\/|$)/.test(relative) || /^output\/\..+\.part$/.test(relative)) return false;
      if (includeFiles) {
        const selected = new Set(includeFiles);
        return selected.has(relative) || [...selected].some(file => file.startsWith(`${relative}/`));
      }
      if (!includeMedia && (relative.startsWith("media/") || relative.startsWith("output/") ||
          /^users\/[^/]+\/(?:originals|thumbnails)(?:\/|$)/.test(relative))) return false;
      return true;
    };
    let total = 0, copied = 0;
    if (upgrade) {
      let size = 0;
      const count = file => {
        if (!includePath(file)) return;
        const stat = fs.lstatSync(file);
        if (stat.isSymbolicLink()) throw new Error("升级备份目录包含链接。");
        if (stat.isDirectory()) {
          for (const name of fs.readdirSync(file)) count(path.join(file, name));
        } else if (stat.isFile()) {
          size += stat.size;
          progress?.("正在统计升级文件", ++total);
        }
      };
      count(resolvedDataDir);
      checkSpace(size);
    }
    // Check both databases across the same copy window. Never publish a manifest
    // for a mixed revision if another connection committed during the snapshot.
    const guards = [];
    try {
      for (const source of includeCanvas ? [db.dbPath, canvas] : [db.dbPath]) {
        if (fs.lstatSync(source).isSymbolicLink()) throw new Error("数据库路径不能为链接。");
        const connection = new DatabaseSync(source, { readOnly: true, timeout: 5000 });
        guards.push({ connection });
        guards.at(-1).version = connection.prepare("PRAGMA data_version").get().data_version;
      }
      progress?.("正在创建数据库快照");
      snapshotDatabase(db.dbPath, snapshotDbPath);
      if (includeCanvas) {
        fs.mkdirSync(dataSnapshotPath, { recursive: true });
        snapshotDatabase(canvas, path.join(dataSnapshotPath, "canvas.db"));
      }
      copyTree(resolvedDataDir, dataSnapshotPath, includePath, () => progress?.("正在复制媒体及配置", ++copied, total));

      for (const { connection, version } of guards) {
        if (connection.prepare("PRAGMA data_version").get().data_version !== version)
          throw new Error("备份期间数据库发生变更，未生成有效快照。请在任务完成后重试。");
      }
    } finally {
      for (const { connection } of guards) connection.close();
    }
    const paths = [snapshotDbPath, ...listFiles(dataSnapshotPath)];
    const files = paths.map((filePath, index) => {
      progress?.("正在计算备份 SHA-256", index + 1, paths.length);
      return {
        path: path.relative(snapshotPath, filePath).replace(/\\/g, "/"),
        bytes: fs.statSync(filePath).size,
        sha256: hashFile(filePath),
      };
    });
    if (upgrade) {
      for (const [index, file] of files.entries()) {
        progress?.("正在核对原件", index + 1, files.length);
        if (file.path.startsWith("data/") && file.path !== "data/canvas.db" &&
            hashFile(path.join(resolvedDataDir, file.path.slice(5))) !== file.sha256)
          throw new Error("升级备份与源文件不一致。");
      }
    }
    const manifest = {
      formatVersion: BACKUP_FORMAT_VERSION,
      kind: prefix,
      createdAt: createdAt.toISOString(),
      includeMedia: Boolean(includeMedia),
      completeData: Boolean(includeMedia && !includeFiles),
      schemaVersion: databaseSchema(snapshotDbPath),
      ...(upgrade && { upgrade }),
      files,
    };
    fs.writeFileSync(path.join(snapshotPath, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
    return { path: snapshotPath, ...manifest };
  }

  function verifySnapshot(snapshotPath, progress) {
    const resolvedSnapshot = path.resolve(snapshotPath);
    if (!isInside(resolvedBackupDir, resolvedSnapshot) || resolvedSnapshot === resolvedBackupDir) {
      return { ok: false, databaseOk: false, filesChecked: 0, errors: ["Snapshot path is outside the backup directory."] };
    }
    const errors = [];
    let manifest;
    try {
      manifest = JSON.parse(fs.readFileSync(path.join(resolvedSnapshot, "manifest.json"), "utf8"));
    } catch {
      return { ok: false, databaseOk: false, filesChecked: 0, errors: ["Snapshot manifest is missing or invalid."] };
    }
    if (!Array.isArray(manifest.files) || !manifest.files.some(file => file.path === "system.sqlite"))
      return { ok: false, databaseOk: false, filesChecked: 0, errors: ["缺少系统数据库清单。"] };
    if (manifest.upgrade) {
      const paths = new Set(manifest.files.map(file => file.path));
      const actual = listFiles(path.join(resolvedSnapshot, "data"));
      if (actual.length + 1 !== paths.size || paths.size !== manifest.files.length ||
          actual.some(file => !paths.has(path.relative(resolvedSnapshot, file).replaceAll("\\", "/"))) ||
          (manifest.upgrade.hasCanvas && !paths.has("data/canvas.db")))
        errors.push("升级快照文件清单不完整。");
    }
    let filesChecked = 0;
    for (const file of Array.isArray(manifest.files) ? manifest.files : []) {
      const filePath = path.resolve(resolvedSnapshot, String(file.path || ""));
      if (!isInside(resolvedSnapshot, filePath) || !fs.existsSync(filePath)) {
        errors.push(`Missing file: ${file.path}`);
        continue;
      }
      filesChecked += 1;
      progress?.("正在验证备份完整性", filesChecked, manifest.files.length);
      if (fs.statSync(filePath).size !== Number(file.bytes) || hashFile(filePath) !== file.sha256) {
        errors.push(`Checksum mismatch: ${file.path}`);
      }
    }
    let databaseOk = false;
    let encryptedProviderSecretCount = 0;
    let snapshotDb = null;
    try {
      snapshotDb = new DatabaseSync(path.join(resolvedSnapshot, "system.sqlite"), { readOnly: true });
      const row = snapshotDb.prepare("PRAGMA quick_check").get();
      databaseOk = String(row?.quick_check || Object.values(row || {})[0] || "") === "ok";
      if (!databaseOk) errors.push("Snapshot database quick check failed.");
      if (manifest.files.some(file => file.path === "data/canvas.db")) {
        const canvas = new DatabaseSync(path.join(resolvedSnapshot, "data", "canvas.db"), { readOnly: true });
        try {
          if (canvas.prepare("PRAGMA quick_check").get().quick_check !== "ok") errors.push("画布快照完整性校验失败。");
        } finally { canvas.close(); }
      }
      const providerTable = snapshotDb.prepare(`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'providers'
      `).get();
      if (providerTable) {
        const secretRow = snapshotDb.prepare(`
          SELECT
            SUM(CASE WHEN encrypted_api_key <> '' THEN 1 ELSE 0 END) +
            SUM(CASE WHEN encrypted_wallet_key <> '' THEN 1 ELSE 0 END) AS count
          FROM providers
        `).get();
        encryptedProviderSecretCount = Number(secretRow?.count || 0);
      }
    } catch (error) {
      errors.push(`Snapshot database failed to open: ${error.message}`);
    } finally {
      if (snapshotDb) snapshotDb.close();
    }

    if (encryptedProviderSecretCount > 0) {
      const keyRelativePath = "data/security/provider-master.key";
      const keyEntry = (Array.isArray(manifest.files) ? manifest.files : []).find((file) => (
        String(file.path || "").replace(/\\/g, "/") === keyRelativePath
      ));
      const keyPath = path.join(resolvedSnapshot, ...keyRelativePath.split("/"));
      if (!keyEntry || !fs.existsSync(keyPath)) {
        errors.push("Provider master key is missing from a snapshot that contains encrypted provider secrets.");
      } else if (fs.statSync(keyPath).size !== 32) {
        errors.push("Provider master key must be exactly 32 bytes when encrypted provider secrets are present.");
      }
    }
    return { ok: databaseOk && errors.length === 0, databaseOk, filesChecked, errors, manifest };
  }

  function listSnapshots() {
    if (!fs.existsSync(resolvedBackupDir)) return [];
    return fs.readdirSync(resolvedBackupDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !/^\.upgrade-[a-f0-9]{24}$/.test(entry.name))
      .flatMap((entry) => {
        const snapshotPath = path.join(resolvedBackupDir, entry.name);
        try {
          const manifest = JSON.parse(fs.readFileSync(path.join(snapshotPath, "manifest.json"), "utf8"));
          return [{ path: snapshotPath, name: entry.name, kind: manifest.kind, createdAt: manifest.createdAt, includeMedia: manifest.includeMedia }];
        } catch {
          return [];
        }
      })
      .sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)));
  }

  // Offline only. Materialize a verified program/data pair beside the active data.
  // Never switch pointers or overwrite the user's current data directory.
  function prepareVersionRestore(snapshotPath, destination, schemaVersion) {
    const target = path.resolve(destination);
    if (fs.existsSync(target) || isInside(resolvedDataDir, target) || isInside(resolvedBackupDir, target))
      throw new Error("版本恢复必须使用数据与备份目录之外的新目录。");
    const { ok, manifest } = verifySnapshot(snapshotPath);
    if (!ok || !manifest.completeData || !manifest.includeMedia ||
        !manifest.files.some(entry => entry.path === "system.sqlite") ||
        databaseSchema(path.join(snapshotPath, "system.sqlite")) !== schemaVersion ||
        manifest.schemaVersion !== schemaVersion) throw new Error("请选择与程序版本匹配的完整数据快照。");
    const parent = fs.realpathSync(path.dirname(target));
    if (isInside(fs.realpathSync(resolvedDataDir), parent) || isInside(fs.realpathSync(resolvedBackupDir), parent))
      throw new Error("版本恢复目录不能指向当前数据或备份。");
    const staging = fs.mkdtempSync(path.join(parent, ".restore-"));
    for (const entry of manifest.files) {
      const name = entry.path === "system.sqlite" ? entry.path : entry.path.slice(5);
      if (entry.path !== "system.sqlite" && (!entry.path.startsWith("data/") || /^system\.sqlite/i.test(name)) ||
          /[\\:]/.test(name) || name.split("/").some(part => !part || part === "." || part === "..") ||
          /^canvas\.db-(wal|shm|journal)$/i.test(name)) throw new Error("快照包含异常路径。");
      const from = path.join(snapshotPath, entry.path);
      const to = path.join(staging, name);
      if (!isInside(fs.realpathSync(resolvedBackupDir), fs.realpathSync(from)) || !fs.lstatSync(from).isFile())
        throw new Error("备份文件路径异常。");
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
      if (hashFile(to) !== entry.sha256) throw new Error("恢复副本校验失败。");
    }
    fs.renameSync(staging, target);
    return { dataDir: target, schemaVersion, files: manifest.files.length };
  }

  function restoreSnapshot(snapshotPath) {
    const verification = verifySnapshot(snapshotPath);
    if (!verification.ok) {
      const error = new Error(`Snapshot verification failed: ${verification.errors.join("; ")}`);
      error.code = "invalid_snapshot";
      throw error;
    }
    if (databaseSchema(db.dbPath) !== databaseSchema(path.join(snapshotPath, "system.sqlite")))
      throw new Error("禁止跨数据库版本直接覆盖。请停服、保存当前完整快照，并在独立目录恢复配套版本。");
    // Never overlay a live canvas WAL with a standalone snapshot.
    if (fs.existsSync(path.join(snapshotPath, "data", "canvas.db")) &&
        ["-wal", "-shm", "-journal"].some(suffix => fs.existsSync(path.join(resolvedDataDir, "canvas.db" + suffix))))
      throw new Error("请先关闭画布数据库并核验日志，再离线恢复。");
    const resolvedSnapshot = path.resolve(snapshotPath);
    const entries = verification.manifest.files;
    if (!entries.some(file => file.path === "system.sqlite")) throw new Error("缺少系统数据库清单。");
    const targets = [];
    for (const { path: name } of entries) {
      if (name === "system.sqlite") continue;
      if (!name.startsWith("data/") || /[\\:]/.test(name) ||
          /^data\/(?:system\.sqlite|canvas\.db-(?:wal|shm|journal))/i.test(name))
        throw new Error("快照含不安全路径或独立数据库日志，请先离线核验。");
      let target = resolvedDataDir;
      for (const part of name.slice(5).split("/")) {
        if (!part || part === "." || part === "..") throw new Error("无效的恢复路径。");
        target = path.join(target, part);
        if (fs.existsSync(target)) {
          const stat = fs.lstatSync(target);
          if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink !== 1))
            throw new Error("恢复目标不能为链接。");
        }
      }
      if (isInside(resolvedBackupDir, target)) throw new Error("不可覆盖备份目录。");
      targets.push([path.join(resolvedSnapshot, name), target]);
    }
    const safetySnapshot = createSnapshot({ includeMedia: true, kind: "pre-restore" });
    if (!verifySnapshot(safetySnapshot.path).ok) throw new Error("恢复前快照校验失败。");
    db.close();
    for (const file of [db.dbPath, path.join(resolvedDataDir, "canvas.db")]) {
      for (const suffix of ["-wal", "-journal"]) {
        const sidecar = file + suffix;
        if (fs.existsSync(sidecar) && fs.statSync(sidecar).size) throw new Error("数据库仍有未合并日志，已停止恢复。");
      }
    }
    // Only copy checked entries. A read-only SQLite verification can itself
    // create transient sidecars which must never be restored.
    fs.copyFileSync(path.join(resolvedSnapshot, "system.sqlite"), db.dbPath);
    for (const [source, target] of targets) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(source, target);
    }
    return { ok: true, requiresRestart: true, restoredFrom: resolvedSnapshot, safetySnapshot: safetySnapshot.path };
  }

  return {
    createSnapshot,
    listSnapshots,
    verifySnapshot,
    restoreSnapshot,
    prepareVersionRestore,
  };
}

module.exports = {
  BACKUP_FORMAT_VERSION,
  createBackupService,
  hashFile,
  databaseSchema,
};
